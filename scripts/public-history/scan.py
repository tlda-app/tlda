#!/usr/bin/env python3
"""Flag content that needs a human ruling before a public push. It only flags;
nothing is removed. Output is metadata: class, where, path or commit, line,
fingerprint. No matched text or value is printed.

  scan.py GIT_DIR (--tree REV | --history REV | --range 'REV-LIST ARGS')
          [--old-ids FILE] [--reviewed FILE] [--fail-on-flags]

Classes:
  quote        an agent quoting Skip by name (delete if plain; filter only if
               embarrassing: #4155700, #9730112)
  rude-quote   profanity within one line of his name (cruelty is what he ruled
               out, not swearing: #9730994; a human decides which this is)
  credential   a credential shape (only privilege-granting ones need the filter:
               #8615807; a human decides)
  old-id       a commit id from the pre-filter history (FILE from filter-once.sh)
--reviewed FILE lists fingerprints a human has ruled on (first column); they are
not reported. --fail-on-flags exits 1 when anything is reported.
"""
import argparse, bisect, hashlib, re, subprocess, sys

NAME = re.compile(r'\bSkip\b')
QUOTE = [
    re.compile(r'\bSkip\b\s*(?:,\s*\d{4}-\d{2}-\d{2}[^:\n]{0,30})?:\s*["“]'),
    re.compile(r'\bSkip\b\s+(?:said|says|wrote|asked|called it|put it)\b'),
    re.compile(r'\bSkip(?:\'|’)s\s+(?:words|rule|call|ask|request|quote|instruction)\b'),
    re.compile(r'["”]\s*(?:—|--|-)\s*Skip\b'),
]
PROFANE = re.compile(r'\b(?:fuck\w*|shit\w*|asshole\w*|bitch\w*|dick\b|damn\w*|crap\w*)', re.I)
CREDENTIAL = [
    re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b'),
    re.compile(r'\bgithub_pat_[A-Za-z0-9_]{40,}\b'),
    re.compile(r'\bsk-(?:ant-)?[A-Za-z0-9_\-]{20,}\b'),
    re.compile(r'\bAKIA[0-9A-Z]{16}\b'),
    re.compile(r'\bxox[abprs]-[A-Za-z0-9\-]{10,}\b'),
    re.compile(r'\btskey-[A-Za-z0-9\-]{10,}\b'),
    re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----'),
    re.compile(r'[a-z][a-z0-9+.\-]*://[^/\s:@]+:[^/\s@]{6,}@'),
    re.compile(r'(?i)\b(?:token|secret|password|passwd|api[_-]?key)\b["\']?\s*[:=]\s*["\']?[A-Za-z0-9_\-+/=]{20,}'),
]
HEX = re.compile(r'\b[0-9a-f]{7,40}\b')
MAX_BYTES = 8 << 20


def git(git_dir, *args, text=True):
    return subprocess.run(['git', '--git-dir', git_dir, *args], check=True, capture_output=True, text=text).stdout


def fingerprint(kind, where, line_text):
    return hashlib.sha256(f'{kind}\0{where}\0{line_text.strip()}'.encode()).hexdigest()[:16]


def has_prefix(sorted_ids, token):
    i = bisect.bisect_left(sorted_ids, token)
    return i < len(sorted_ids) and sorted_ids[i].startswith(token)


class OldIds:
    """Pre-filter commit ids. A token names old history when it prefixes an old
    id and no id of the history being scanned."""
    def __init__(self, ids, current):
        self.ids = sorted(set(ids))
        self.full = set(self.ids)
        self.current = sorted(set(current))

    def hit(self, token):
        return has_prefix(self.ids, token) and not has_prefix(self.current, token)


def scan_text(text, where, path, old, out):
    lines = text.split('\n')
    for n, line in enumerate(lines, 1):
        named = NAME.search(line)
        if named and any(p.search(line) for p in QUOTE):
            out.append(('quote', where, path, n, fingerprint('quote', path, line)))
        if named or (NAME.search(lines[n - 2]) if n > 1 else None) or (NAME.search(lines[n]) if n < len(lines) else None):
            if PROFANE.search(line):
                out.append(('rude-quote', where, path, n, fingerprint('rude-quote', path, line)))
        for pattern in CREDENTIAL:
            m = pattern.search(line)
            if m:
                out.append(('credential', where, path, n, fingerprint('credential', path, m.group(0))))
                break
        if old:
            for token in HEX.findall(line):
                if old.hit(token):
                    out.append(('old-id', where, path, n, fingerprint('old-id', path, token)))
                    break


def blobs(git_dir, pairs):
    """pairs: (blob id, path). Yields (path, text) for text blobs."""
    pairs = list(pairs)
    if not pairs:
        return
    proc = subprocess.run(['git', '--git-dir', git_dir, 'cat-file', '--batch'],
                          input=''.join(f'{b}\n' for b, _ in pairs).encode(), check=True, capture_output=True)
    data, pos = proc.stdout, 0
    for _, path in pairs:
        header_end = data.index(b'\n', pos)
        oid, kind, size = data[pos:header_end].split(b' ')
        size = int(size)
        body = data[header_end + 1: header_end + 1 + size]
        pos = header_end + 1 + size + 1
        if kind != b'blob' or size > MAX_BYTES or b'\0' in body[:8000]:
            continue
        yield path, body.decode('utf-8', 'replace')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('git_dir')
    scope = ap.add_mutually_exclusive_group(required=True)
    scope.add_argument('--tree')
    scope.add_argument('--history')
    scope.add_argument('--range', help='rev-list arguments, as one string')
    ap.add_argument('--old-ids')
    ap.add_argument('--reviewed')
    ap.add_argument('--fail-on-flags', action='store_true')
    a = ap.parse_args()
    g = a.git_dir

    rev_args = [a.tree] if a.tree else [a.history] if a.history else a.range.split()
    commits = git(g, 'rev-list', *rev_args).split() if not a.tree else []
    old = None
    if a.old_ids:
        with open(a.old_ids) as f:
            old_ids = [line.strip() for line in f if line.strip()]
        old = OldIds(old_ids, git(g, 'rev-list', '--all').split())

    out = []
    if a.tree:
        listing = git(g, 'ls-tree', '-r', '-z', a.tree).split('\0')
        pairs = [(e.split('\t', 1)[0].split()[2], e.split('\t', 1)[1]) for e in listing if e and e.split()[1] == 'blob']
        for path, text in blobs(g, pairs):
            scan_text(text, 'tree', path, old, out)
    else:
        seen = set()
        pairs = []
        for c in commits:
            message = git(g, 'log', '-1', '--format=%B', c)
            scan_text(message, 'message', c, old, out)
            if old and c in old.full:
                out.append(('old-id', 'commit', c, 0, fingerprint('old-id', c, c)))
            listing = git(g, 'diff-tree', '-r', '-z', '--no-renames', '--root', '--no-commit-id', c).split('\0')
            for i in range(0, len(listing) - 1, 2):
                meta, path = listing[i], listing[i + 1]
                fields = meta.split()
                if len(fields) < 5 or fields[3] == '0' * 40 or fields[3] in seen:
                    continue
                seen.add(fields[3])
                pairs.append((fields[3], path))
        for path, text in blobs(g, pairs):
            scan_text(text, 'history', path, old, out)

    reviewed = set()
    if a.reviewed:
        with open(a.reviewed) as f:
            reviewed = {line.split()[0] for line in f if line.strip() and not line.startswith('#')}
    report = sorted({row for row in out if row[4] not in reviewed})
    print('class\twhere\tpath\tline\tfingerprint')
    for row in report:
        print('\t'.join(map(str, row)))
    counts = {}
    for row in report:
        counts[row[0]] = counts.get(row[0], 0) + 1
    print(f'{len(report)} flagged ({", ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "none"}); '
          f'{len(reviewed)} reviewed fingerprints; scope {" ".join(rev_args)}', file=sys.stderr)
    sys.exit(1 if a.fail_on_flags and report else 0)


if __name__ == '__main__':
    main()

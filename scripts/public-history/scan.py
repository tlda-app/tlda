#!/usr/bin/env python3
"""Flag content that needs a human ruling before a public push. It only flags;
nothing is removed. Output is metadata: class, where, path or commit, line,
fingerprint, first-seen commit, hint. No matched text or value is printed.

  scan.py GIT_DIR (--tree REV | --history REV | --range 'REV-LIST ARGS')
          [--old-ids FILE] [--reviewed FILE] [--group] [--fail-on-flags]
          [--no-fail CLASS ...]

Classes:
  quote          an agent quoting Skip by name (delete if plain; filter only if
                 embarrassing: #4155700, #9730112)
  rude-quote     profanity within one line of his name (cruelty is what he ruled
                 out, not swearing: #9730994; a human decides which this is)
  credential     a credential shape (only privilege-granting ones need the
                 filter: #8615807; a human decides)
  personal-path  a literal /Users/<name>/ or /home/<name>/ path (#10848884)
  tailnet-host   a literal Tailscale host name (*.ts.net), with the stage tool's
                 pattern; names under a placeholder tailnet (my-tailnet,
                 example, example-tailnet, your-tailnet, tailnet-name) are not
                 flagged
  old-id         a pre-filter commit id inside a file or message (FILE from
                 filter-once.sh); fine in file contents per #10848872
  old-commit     a commit that is itself from the pre-filter history
Hint `skip-as-word` marks a quote or rude-quote whose "Skip" reads as the verb
or a code word ("Skip the …", "Skip(", a label), for bulk review.

--group prints the flags grouped by file and by first-seen commit. Each group
has an id that is the hash of its members' fingerprints, so a ruling on a group
id covers exactly those members and no flag added later.
--reviewed FILE lists fingerprints or group ids a human has ruled on (first
column); they are not reported.
--fail-on-flags exits 1 when anything is reported, except classes named with
--no-fail.
"""
import argparse, bisect, fnmatch, hashlib, re, subprocess, sys

NAME = re.compile(r'\bSkip\b')
QUOTE = [
    re.compile(r'\bSkip\b\s*(?:,\s*\d{4}-\d{2}-\d{2}[^:\n]{0,30})?:\s*["“]'),
    re.compile(r'\bSkip\b\s+(?:said|says|wrote|asked|called it|put it)\b'),
    re.compile(r'\bSkip(?:\'|’)s\s+(?:words|rule|call|ask|request|quote|instruction)\b'),
    re.compile(r'["”]\s*(?:—|--|-)\s*Skip\b'),
]
WORD_USE = re.compile(r'\bSkip\b(?:\s*\(|\s+(?:the|this|that|these|those|it|if|when|unless|any|all|a|an|empty|over|past|ahead|to|for|rest|missing|already|non)\b|["\'`]\s*[,)\]}])')
PROFANE = re.compile(r'\b(?:fuck\w*|shit\w*|asshole\w*|bitch\w*|dick\b|damn\w*|crap\w*)', re.I)


class CredentialUrl:
    pattern = re.compile(r'[a-z][a-z0-9+.\-]*://[^/\s:@]+:[^/\s@]{6,}@')
    authentication = re.compile(r'://[^/\s:@]+:[^/\s@]{6,}@')
    scheme_chars = frozenset('abcdefghijklmnopqrstuvwxyz0123456789+.-')

    def search(self, line):
        # Locate the authority first. Starting the original greedy scheme at
        # every letter makes long non-URL data quadratic; match once instead.
        for auth in self.authentication.finditer(line):
            start = end = auth.start()
            while start and line[start - 1] in self.scheme_chars:
                start -= 1
            while start < end and not 'a' <= line[start] <= 'z':
                start += 1
            if start < end:
                return self.pattern.match(line, start)


CREDENTIAL = [
    re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b'),
    re.compile(r'\bgithub_pat_[A-Za-z0-9_]{40,}\b'),
    re.compile(r'\bsk-(?:ant-)?[A-Za-z0-9_\-]{20,}\b'),
    re.compile(r'\bAKIA[0-9A-Z]{16}\b'),
    re.compile(r'\bxox[abprs]-[A-Za-z0-9\-]{10,}\b'),
    re.compile(r'\btskey-[A-Za-z0-9\-]{10,}\b'),
    re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----'),
    CredentialUrl(),
    re.compile(r'(?i)\b(?:token|secret|password|passwd|api[_-]?key)\b["\']?\s*[:=]\s*["\']?[A-Za-z0-9_\-+/=]{20,}'),
]
PERSONAL_PATH = re.compile(r'/(?:Users|home)/[A-Za-z0-9._-]+/')
# The pattern cli/lib/stage-front-end.mjs uses for a shared build, so the two agree.
TAILNET_HOST = re.compile(r'\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b', re.I)
TAILNET_SUFFIX = re.compile(r'\.ts\.net\b', re.I)
PLACEHOLDER_TAILNETS = {'my-tailnet', 'example', 'example-tailnet', 'your-tailnet', 'tailnet-name'}
HEX = re.compile(r'\b[0-9a-f]{7,40}\b')
MAX_BYTES = 8 << 20
COLUMNS = ('class', 'where', 'path', 'line', 'fingerprint', 'commit', 'hint')


def git(git_dir, *args, input=None):
    return subprocess.run(['git', '--git-dir', git_dir, *args], input=input, check=True, capture_output=True, text=True).stdout


def digest(*parts):
    return hashlib.sha256('\0'.join(parts).encode()).hexdigest()[:16]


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


def scan_text(text, where, path, commit, old, out):
    lines = text.split('\n')
    def row(kind, n, key, hint=''):
        out.append((kind, where, path, n, digest(kind, path, key.strip()), commit, hint))
    for n, line in enumerate(lines, 1):
        named = NAME.search(line)
        hint = 'skip-as-word' if named and WORD_USE.search(line) else ''
        if named and any(p.search(line) for p in QUOTE):
            row('quote', n, line, hint)
        near = named or (n > 1 and NAME.search(lines[n - 2])) or (n < len(lines) and NAME.search(lines[n]))
        if near and PROFANE.search(line):
            row('rude-quote', n, line, hint)
        for pattern in CREDENTIAL:
            m = pattern.search(line)
            if m:
                row('credential', n, m.group(0))
                break
        m = PERSONAL_PATH.search(line)
        if m:
            row('personal-path', n, line)
        hosts = TAILNET_HOST.findall(line) if TAILNET_SUFFIX.search(line) else []
        for host in dict.fromkeys(h.lower() for h in hosts):
            labels = host[:-len('.ts.net')].split('.')
            if labels[-1] not in PLACEHOLDER_TAILNETS:
                row('tailnet-host', n, host)
        if old:
            for token in HEX.findall(line):
                if old.hit(token):
                    row('old-id', n, token)
                    break


def blobs(git_dir, items, excluded_ids, progress=False):
    """items: (blob id, path, commit). Yields (path, commit, text) for text blobs."""
    items = [item for item in items if item[0] not in excluded_ids]
    if not items:
        return
    # Keep one bounded blob, rather than every historical blob, in memory.
    with subprocess.Popen(['git', '--git-dir', git_dir, 'cat-file', '--batch'],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        try:
            for blob, path, commit in items:
                if progress:
                    print(f'scanning-blob\t{blob}\t{path}', file=sys.stderr, flush=True)
                proc.stdin.write(f'{blob}\n'.encode())
                proc.stdin.flush()
                header = proc.stdout.readline().split()
                if len(header) != 3:
                    raise RuntimeError(f'cat-file returned no object metadata for {blob}')
                _, kind, size = header
                size = int(size)
                keep = kind == b'blob' and size <= MAX_BYTES
                body = bytearray()
                remaining = size
                while remaining:
                    chunk = proc.stdout.read(min(remaining, 65536))
                    if not chunk:
                        raise RuntimeError(f'cat-file truncated object {blob}')
                    remaining -= len(chunk)
                    if keep:
                        body.extend(chunk)
                if proc.stdout.read(1) != b'\n':
                    raise RuntimeError(f'cat-file framing failed for {blob}')
                if keep and b'\0' not in body[:8000]:
                    yield path, commit, body.decode('utf-8', 'replace')
        finally:
            proc.stdin.close()
        if proc.wait():
            raise RuntimeError('cat-file failed')


def collect(g, a, old):
    out = []
    excluded_ids = set()
    def exclude(blob, path):
        if any(fnmatch.fnmatchcase(path, pattern) for pattern in a.exclude_path):
            excluded_ids.add(blob)
    if a.tree:
        listing = git(g, 'ls-tree', '-r', '-z', a.tree).split('\0')
        items = []
        for entry in listing:
            if not entry:
                continue
            meta, path = entry.split('\t', 1)
            if meta.split()[1] == 'blob':
                exclude(meta.split()[2], path)
                items.append((meta.split()[2], path, '-'))
        for path, commit, text in blobs(g, items, excluded_ids, getattr(a, 'progress', False)):
            scan_text(text, 'tree', path, commit, old, out)
        return out, [a.tree]
    rev_args = [a.history] if a.history else a.range.split()
    commits = git(g, 'rev-list', '--reverse', *rev_args).split()
    seen, items = set(), []
    if not commits:
        return out, rev_args
    commit_input = '\n'.join(commits) + '\n'
    messages = git(g, 'log', '--no-walk=unsorted', '--stdin', '--format=%H%x00%B%x00', input=commit_input).split('\0')
    if len(messages) != 2 * len(commits) + 1 or messages[-1].strip():
        raise RuntimeError('commit message framing failed')
    for i, c in enumerate(commits):
        if messages[2 * i].strip() != c:
            raise RuntimeError('commit message order differs from revision walk')
        scan_text(messages[2 * i + 1], 'message', c, c, old, out)
        if old and c in old.full:
            out.append(('old-commit', 'commit', c, 0, digest('old-commit', c), c, ''))
    listing = git(g, 'diff-tree', '--stdin', '--always', '--diff-merges=first-parent', '-r', '-z', '--no-renames', '--root', input=commit_input).split('\0')
    walked, i, c = [], 0, None
    while i < len(listing) - 1:
        token = listing[i]
        i += 1
        if re.fullmatch(r'[0-9a-f]{40}', token):
            c = token
            walked.append(c)
            continue
        if not c or not token.startswith(':') or i >= len(listing) - 1:
            raise RuntimeError('diff-tree metadata framing failed')
        fields, path = token.split(), listing[i]
        i += 1
        if len(fields) != 5:
            raise RuntimeError('diff-tree object metadata missing')
        if fields[1] == '160000':
            continue
        exclude(fields[3], path)
        if fields[3] == '0' * 40 or fields[3] in seen:
            continue
        seen.add(fields[3])
        items.append((fields[3], path, c))
    if walked != commits:
        raise RuntimeError('diff-tree walk does not cover every requested commit in order')
    for path, commit, text in blobs(g, items, excluded_ids, getattr(a, 'progress', False)):
        scan_text(text, 'history', path, commit, old, out)
    # A fingerprint keeps the oldest commit it appeared in.
    first = {}
    for r in out:
        first.setdefault(r[4], r)
    return list(first.values()), rev_args


def groups(rows):
    """(kind, key, members) for each file and each first-seen commit."""
    by = {}
    for r in rows:
        by.setdefault(('file', r[2] if r[1] != 'message' else f'(message {r[2]})'), []).append(r)
        if r[5] != '-':
            by.setdefault(('commit', r[5]), []).append(r)
    result = []
    for (kind, key), members in sorted(by.items()):
        gid = 'g' + digest(*sorted(m[4] for m in members))[:15]
        result.append((kind, key, gid, members))
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('git_dir')
    scope = ap.add_mutually_exclusive_group(required=True)
    scope.add_argument('--tree')
    scope.add_argument('--history')
    scope.add_argument('--range', help='rev-list arguments, as one string')
    ap.add_argument('--old-ids')
    ap.add_argument('--reviewed')
    ap.add_argument('--exclude-path', action='append', default=[], help='do not read matching paths or identical blobs under other paths')
    ap.add_argument('--progress', action='store_true', help='log requested blob identities and paths to stderr, never contents')
    ap.add_argument('--group', action='store_true')
    ap.add_argument('--fail-on-flags', action='store_true')
    ap.add_argument('--no-fail', nargs='*', default=[])
    a = ap.parse_args()
    g = a.git_dir

    old = None
    if a.old_ids:
        with open(a.old_ids) as f:
            old = OldIds([line.strip() for line in f if line.strip()], git(g, 'rev-list', '--all').split())
    rows, scope_args = collect(g, a, old)

    reviewed = set()
    if a.reviewed:
        with open(a.reviewed) as f:
            reviewed = {line.split()[0] for line in f if line.strip() and not line.startswith('#')}
    covered = {m[4] for _, _, gid, members in groups(rows) if gid in reviewed for m in members}
    report = sorted(r for r in rows if r[4] not in reviewed and r[4] not in covered)

    if a.group:
        print('group\tkind\tkey\tcount\tclasses\thints')
        for kind, key, gid, members in groups(report):
            classes = ','.join(f'{c}:{sum(m[0] == c for m in members)}' for c in sorted({m[0] for m in members}))
            hints = ','.join(f'{h}:{sum(m[6] == h for m in members)}' for h in sorted({m[6] for m in members} - {''}))
            print(f'{gid}\t{kind}\t{key}\t{len(members)}\t{classes}\t{hints or "-"}')
            for m in members:
                print(f'  {gid}\t' + '\t'.join(map(str, m)))
    else:
        print('\t'.join(COLUMNS))
        for r in report:
            print('\t'.join(map(str, r)))
    counts = {}
    for r in report:
        counts[r[0]] = counts.get(r[0], 0) + 1
    print(f'{len(report)} flagged ({", ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "none"}); '
          f'{len(reviewed)} reviewed entries; scope {" ".join(scope_args)}', file=sys.stderr)
    failing = [r for r in report if r[0] not in a.no_fail]
    sys.exit(1 if a.fail_on_flags and failing else 0)


if __name__ == '__main__':
    main()

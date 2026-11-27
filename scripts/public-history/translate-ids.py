#!/usr/bin/env python3
"""Rewrite pre-filter commit ids in the current files to their filtered ids, as
one ordinary commit on top of the filtered main (#10848890). Old versions of
files are not touched.

  translate-ids.py GIT_DIR COMMIT_MAP SOURCE_IDS [--ref refs/heads/main] [--dry-run]

COMMIT_MAP  git-filter-repo's commit-map (old new per line)
SOURCE_IDS  every commit id the source repository held (filter-once.sh writes it)

A full or abbreviated (7+ hex) token is rewritten when it prefixes exactly one
mapped old id and no id of the filtered history; the new id keeps the token's
length. A token that names a source commit with no image (left out of the
filter, or pruned) or that is ambiguous is reported for a person, not guessed.
A token that names nothing in either history is left alone.

Prints one row per rewrite or report: action, path, line, old token, new token.
Commit ids are history metadata, not content; no other text is printed.
"""
import argparse, bisect, fnmatch, os, re, subprocess, sys, tempfile

HEX = re.compile(r'\b[0-9a-f]{7,40}\b')
MAX_BYTES = 8 << 20


def git(g, *args, env=None, input=None):
    return subprocess.run(['git', '--git-dir', g, *args], check=True, capture_output=True,
                          env=env, input=input).stdout


def matches(sorted_ids, token):
    i = bisect.bisect_left(sorted_ids, token)
    found = []
    while i < len(sorted_ids) and sorted_ids[i].startswith(token):
        found.append(sorted_ids[i])
        i += 1
    return found


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('git_dir')
    ap.add_argument('commit_map')
    ap.add_argument('source_ids')
    ap.add_argument('--ref', default='refs/heads/main')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--exclude-path', action='append', default=[], help='do not read matching paths or identical blobs under other paths')
    a = ap.parse_args()
    g = a.git_dir

    mapping = {}
    with open(a.commit_map) as f:
        next(f)
        for line in f:
            old, new = line.split()
            mapping[old] = new
    old_ids = sorted(mapping)
    with open(a.source_ids) as f:
        source = sorted({line.strip() for line in f if line.strip()})
    current = sorted(git(g, 'rev-list', '--all').decode().split())
    tip = git(g, 'rev-parse', '--verify', a.ref).decode().strip()

    def translate(token):
        if matches(current, token):
            return None, None
        olds = matches(old_ids, token)
        if len(olds) == 1 and mapping[olds[0]] != '0' * 40:
            return 'rewrite', mapping[olds[0]][:len(token)]
        if len(olds) > 1:
            return 'ambiguous', '-'
        if olds or matches(source, token):
            return 'unmapped', '-'
        return None, None

    rows, changed, items, excluded = [], [], [], set()
    for entry in git(g, 'ls-tree', '-r', '-z', tip).decode().split('\0'):
        if not entry:
            continue
        meta, path = entry.split('\t', 1)
        mode, kind, blob = meta.split()
        if kind != 'blob':
            continue
        if any(fnmatch.fnmatchcase(path, pattern) for pattern in a.exclude_path):
            excluded.add(blob)
        items.append((mode, path, blob))
    for mode, path, blob in items:
        if blob in excluded:
            continue
        body = git(g, 'cat-file', 'blob', blob)
        if len(body) > MAX_BYTES or b'\0' in body[:8000]:
            continue
        try:
            text = body.decode('utf-8')
        except UnicodeDecodeError:
            continue
        lines = text.split('\n')
        dirty = False
        for n, line in enumerate(lines):
            def replace(m):
                nonlocal dirty
                action, new = translate(m.group(0))
                if action:
                    rows.append((action, path, n + 1, m.group(0), new))
                if action == 'rewrite':
                    dirty = True
                    return new
                return m.group(0)
            lines[n] = HEX.sub(replace, line)
        if dirty:
            changed.append((mode, path, '\n'.join(lines).encode('utf-8')))

    print('action\tpath\tline\told\tnew')
    for r in rows:
        print('\t'.join(map(str, r)))
    counts = {k: sum(r[0] == k for r in rows) for k in ('rewrite', 'unmapped', 'ambiguous')}
    print(f'{counts["rewrite"]} rewritten in {len(changed)} files; {counts["unmapped"]} unmapped; '
          f'{counts["ambiguous"]} ambiguous', file=sys.stderr)
    if a.dry_run or not changed:
        return
    with tempfile.TemporaryDirectory() as tmp:
        env = {**os.environ, 'GIT_INDEX_FILE': os.path.join(tmp, 'index')}
        git(g, 'read-tree', tip, env=env)
        for mode, path, content in changed:
            blob = git(g, 'hash-object', '-w', '--stdin', input=content).decode().strip()
            git(g, 'update-index', '--cacheinfo', f'{mode},{blob},{path}', env=env)
        tree = git(g, 'write-tree', env=env).decode().strip()
    message = (f'Translate pre-filter commit ids in current files\n\n'
               f'{counts["rewrite"]} ids rewritten to their filtered ids in {len(changed)} files, '
               f'from the filter\'s commit map.\n').encode()
    commit = git(g, 'commit-tree', tree, '-p', tip, input=message).decode().strip()
    git(g, 'update-ref', a.ref, commit, tip)
    print(f'committed {commit} on {a.ref}', file=sys.stderr)


if __name__ == '__main__':
    main()

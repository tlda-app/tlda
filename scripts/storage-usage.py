#!/usr/bin/env python3
"""Read-only disk and Git inventory. Sizes are bytes unless named otherwise.

Run separately on each host. du counts APFS clones independently; filesystem
free space, rather than a sum of du entries, measures actual headroom. Never
reads file contents outside Git and never removes, repacks, or rewrites data.
"""
import argparse
import collections
import datetime
import json
import os
import socket
import subprocess


def run(args, **kwargs):
    return subprocess.run(args, capture_output=True, check=True, **kwargs).stdout


def directory_usage(root, depth):
    command = ['du', '-k', '-d', str(depth), root]
    result = subprocess.run(command, capture_output=True, text=True)
    rows = []
    for line in result.stdout.splitlines():
        size, path = line.split('\t', 1)
        rows.append({'path': path, 'allocated_bytes': int(size) * 1024})
    children = [r for r in rows if os.path.dirname(r['path']) == root]
    grandchildren = collections.Counter()
    for row in rows:
        parts = os.path.relpath(row['path'], root).split(os.sep)
        if len(parts) == 2:
            grandchildren[parts[1]] += row['allocated_bytes']
    return {
        'root': root, 'command': command, 'exit_status': result.returncode,
        'errors': result.stderr.splitlines(),
        'total': next((r for r in rows if r['path'] == root), None),
        'children': sorted(children, key=lambda r: r['allocated_bytes'], reverse=True),
        'grandchildren_by_name': dict(grandchildren.most_common()),
    }


def category(path):
    parts = path.lower().split('/')
    if 'scratch' in parts:
        return 'scratch (includes evidence and submissions; not disposable)'
    if any(p.endswith('_cache') for p in parts):
        return 'generated R/knitr cache'
    if '_freeze' in parts:
        return 'Quarto freeze'
    if any(p in ('_book', '_site', '.quarto', 'site_libs') or p.endswith('_files') for p in parts):
        return 'generated render/support trees'
    extension = os.path.splitext(path)[1].lower()
    if extension in ('.html', '.js', '.css', '.map'):
        return 'web assets (authored or generated)'
    if extension in ('.qmd', '.md', '.tex', '.r', '.py', '.yml', '.yaml', '.bib'):
        return 'text/source'
    if extension in ('.png', '.jpg', '.jpeg', '.svg', '.gif', '.webp'):
        return 'images/figures'
    if extension == '.pdf':
        return 'PDFs'
    return 'data/other'


def git_usage(repo):
    def git(*args):
        return run(['git', '-C', repo, *args])
    current = {}
    for row in git('ls-tree', '-rl', 'HEAD').decode().splitlines():
        metadata, path = row.split('\t', 1)
        _, kind, sha, size = metadata.split()
        if kind == 'blob':
            current[sha] = (int(size), path)
    names = {}
    for row in git('rev-list', '--objects', '--all').decode().splitlines():
        sha, _, path = row.partition(' ')
        names[sha] = path
    metadata = run(
        ['git', '-C', repo, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize) %(objectsize:disk)'],
        input=('\n'.join(names) + '\n').encode(),
    )
    history = collections.defaultdict(lambda: {'blobs': 0, 'logical_bytes': 0, 'object_disk_bytes': 0})
    head = collections.Counter()
    for size, path in current.values():
        head[category(path)] += size
    blobs = []
    for row in metadata.decode().splitlines():
        sha, kind, size, disk = row.split()
        if kind != 'blob':
            continue
        path = names[sha]
        size, disk = int(size), int(disk)
        entry = history[category(path)]
        entry['blobs'] += 1
        entry['logical_bytes'] += size
        entry['object_disk_bytes'] += disk
        blobs.append({'sha': sha, 'path': path, 'logical_bytes': size,
                      'object_disk_bytes': disk, 'at_head': sha in current})
    largest = sorted(blobs, key=lambda b: b['logical_bytes'], reverse=True)[:15]
    for blob in largest:
        blob['addition_commits'] = git(
            'log', '--all', '--full-history', '-m', '--reverse', '--diff-filter=A',
            '--format=%H %aI %an %s', '--find-object=' + blob['sha'],
        ).decode().strip()
    return {
        'repo': repo, 'head': git('rev-parse', 'HEAD').decode().strip(),
        'object_counts': git('count-objects', '-v').decode(),
        'all_history_unique_blobs_by_category': dict(history),
        'head_unique_blob_bytes_by_category': dict(head),
        'history_only_logical_bytes': sum(b['logical_bytes'] for b in blobs if not b['at_head']),
        'largest_blobs': largest,
        'note': 'Paths use rev-list first occurrence. Blob totals deduplicate identical content; object disk sizes exclude pack/index overhead.',
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', action='append', default=[])
    parser.add_argument('--depth', type=int, default=2, choices=(1, 2))
    parser.add_argument('--repo')
    parser.add_argument('--output', help='JSON destination; omitted prints to stdout')
    args = parser.parse_args()
    report = {'host': socket.gethostname(), 'started_utc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'filesystem': run(['df', '-k', '/System/Volumes/Data' if os.path.exists('/System/Volumes/Data') else '/']).decode(),
              'directories': [directory_usage(os.path.abspath(os.path.expanduser(p)), args.depth) for p in args.directory]}
    if args.repo:
        report['git'] = git_usage(os.path.abspath(os.path.expanduser(args.repo)))
    report['finished_utc'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    encoded = json.dumps(report, indent=2) + '\n'
    if args.output:
        with open(args.output, 'w') as stream:
            stream.write(encoded)
        print(args.output)
    else:
        print(encoded, end='')


if __name__ == '__main__':
    main()

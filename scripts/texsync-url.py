#!/usr/bin/env python3
"""Open a texsync source address through the existing local editor and mounts."""
import json
import os
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit

EDITOR_COMMAND = "zed"
SOURCE_HOST = None


def source_address(url):
    parsed = urlsplit(url)
    if parsed.scheme != "texsync" or parsed.netloc != "file":
        raise ValueError("Expected texsync://file/absolute/path:line[:column]")
    match = re.fullmatch(r"(.+?):([1-9][0-9]*)(?::([1-9][0-9]*))?", unquote(parsed.path))
    if not match or not match[1].startswith("/"):
        raise ValueError("Source address needs an absolute file and positive line")
    return match[1], match[2], match[3]


def mounted_source(file, mounts, source_host=None, exists=os.path.isfile):
    if not source_host:
        if exists(file):
            return file
        raise ValueError(f"Source {file} is absent locally; no source host is configured, so NFS exports were not guessed")
    candidates = set()
    for entry in mounts.splitlines():
        match = re.fullmatch(r"(.+?):(/.*?) on (.*?) \(nfs[, )].*", entry)
        if not match:
            continue
        host, remote, local = match.groups()
        if host != source_host:
            continue
        remote = remote.rstrip("/")
        if not file.startswith(remote + "/"):
            continue
        mapped = local.rstrip("/") + file[len(remote):]
        if exists(mapped):
            candidates.add(mapped)
    if len(candidates) == 1:
        return candidates.pop()
    if candidates:
        raise ValueError(f"Source {file} from {source_host} exists through several NFS mounts: {', '.join(sorted(candidates))}")
    raise ValueError(f"Source {file} has no existing NFS export/file matching configured host {source_host}")


def editor_arguments(editor, file, line, column):
    position = f"{file}:{line}" + (f":{column}" if column else "")
    family = os.path.basename(editor)
    if family in ("code", "cursor", "codium", "windsurf"):
        return [editor, "-g", position]
    if family in ("vim", "nvim", "vi"):
        return [editor, f"+call cursor({line},{column or '1'})", file]
    return [editor, position]


def main():
    try:
        file, line, column = source_address(sys.argv[1])
        mounts = subprocess.check_output(["/sbin/mount", "-t", "nfs"], text=True) if SOURCE_HOST or not os.path.isfile(file) else ""
        file = mounted_source(file, mounts, SOURCE_HOST)
        subprocess.Popen(editor_arguments(EDITOR_COMMAND, file, line, column))
    except (ValueError, OSError, subprocess.SubprocessError, IndexError) as error:
        message = f"Could not open the source editor: {error}"
        print(message, file=sys.stderr)
        subprocess.run(["/usr/bin/osascript", "-e", 'display alert "Source editor" message ' + json.dumps(message)], check=False)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

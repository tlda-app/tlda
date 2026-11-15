#!/usr/bin/env python3
"""Internal pinned-runtime provisioning for install.mjs; no system mutations."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shlex
import subprocess
import tempfile
import time
import zipfile


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def checksum(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def fetch(urls, target, digest):
    target = Path(target)
    if target.exists():
        require(checksum(target) == digest, f'Checksum mismatch in existing cache: {target}')
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=target.name + '.', dir=target.parent)
    os.close(fd)
    try:
        # Three attempts per official URL, with bounded exponential backoff.
        # install.mjs also enforces one 600s deadline across all phases.
        transient_codes = {5, 6, 7, 18, 28, 52, 55, 56, 92}
        for url in urls:
            for attempt in range(3):
                result = subprocess.run(['curl', '--fail', '--location', '--silent', '--show-error',
                                         '--connect-timeout', '20', '--max-time', '300',
                                         '--write-out', '%{http_code}',
                                         '--proto', '=https', '--proto-redir', '=https', url, '-o', temporary],
                                        capture_output=True, text=True)
                if result.returncode == 0:
                    require(checksum(temporary) == digest, f'Checksum mismatch from official source: {url}')
                    os.replace(temporary, target)
                    print(f'Verified {target.name}', flush=True)
                    return target
                status = (getattr(result, 'stdout', '') or '').strip()
                transient = result.returncode in transient_codes or (status.isdigit() and (int(status) in {408, 429} or 500 <= int(status) <= 599))
                if not transient or attempt == 2:
                    print(f'Download failed: {url} (curl {result.returncode}, HTTP {status or "unknown"})', flush=True)
                    break
                delay = 2 ** attempt
                print(f'Retrying {target.name} in {delay}s (curl {result.returncode}, HTTP {status or "unknown"})', flush=True)
                time.sleep(delay)
        raise RuntimeError(f'Official sources unavailable: {urls}')
    finally:
        Path(temporary).unlink(missing_ok=True)


def run(command, **kwargs):
    subprocess.run([str(value) for value in command], check=True, **kwargs)


def provision(prefix, manifest_path):
    release = Path('/etc/os-release').read_text().splitlines()
    require(platform.machine() == 'x86_64' and 'ID=debian' in release and 'VERSION_ID="13"' in release,
            'Pinned cloud runtime requires Debian 13 x86_64 and its compatible native libraries')
    manifest_bytes = manifest_path.read_bytes()
    pins = json.loads(manifest_bytes)
    fingerprint = hashlib.sha256(manifest_bytes + Path(__file__).read_bytes()).hexdigest()
    prefix.mkdir(parents=True, exist_ok=True)
    receipt = prefix / 'receipt.json'
    # A failed repair must never leave a valid success receipt.
    receipt.unlink(missing_ok=True)
    downloads = prefix / 'downloads'
    def archive(pin):
        return fetch(pin.get('urls', [pin.get('url')]), downloads / pin.get('file', Path(pin.get('url', '')).name), pin['sha256'])
    for name in ['node', 'cmake']:
        target = prefix / name
        target.mkdir(exist_ok=True)
        run(['tar', '-xf', archive(pins[name]), '--strip-components=1', '-C', target])
    chrome = prefix / 'chromium'
    chrome.mkdir(exist_ok=True)
    with zipfile.ZipFile(archive(pins['chromium'])) as bundle:
        for item in bundle.infolist():
            target = chrome / item.filename
            require(target.resolve().is_relative_to(chrome.resolve()), 'Archive path escapes Chromium directory')
            bundle.extract(item, chrome)
            mode = item.external_attr >> 16
            if mode:
                target.chmod(mode & 0o777)
    run(['dpkg-deb', '-x', archive(pins['quarto']), prefix / 'quarto'])
    root = prefix / 'r/root'
    root.mkdir(parents=True, exist_ok=True)
    for pin in pins['rDebPackages']:
        run(['dpkg-deb', '-x', archive(pin), root])
    rhome = root / 'usr/lib/R'
    for link in (rhome / 'etc').iterdir():
        if link.is_symlink() and os.readlink(link).startswith('/etc/R/'):
            target = root / os.readlink(link).lstrip('/')
            link.unlink()
            link.symlink_to(os.path.relpath(target, link.parent))
    (root / 'etc/R/Renviron').write_text((rhome / 'etc/Renviron.ucf').read_text())
    for script in [root / 'usr/bin/R', rhome / 'bin/R']:
        text = script.read_text()
        for path in ['/usr/lib/R', '/usr/share/R/share', '/usr/share/R/include', '/usr/share/R/doc']:
            text = text.replace('"' + path + '"', '"' + str(root) + path + '"')
        script.write_text(text)
    library = prefix / 'r/library'
    library.mkdir(exist_ok=True)
    paths = [str(prefix / path) for path in ['node/bin', 'bin', 'quarto/opt/quarto/bin', 'cmake/bin']]
    env = {key: str(value) for key, value in {
        'R_HOME': rhome, 'RHOME': rhome, 'R_LIBS_USER': library,
        'R_LIBS_SITE': root / 'usr/lib/R/site-library',
        'CHROMIUM_PATH': chrome / 'chrome-linux64/chrome',
        'XDG_CACHE_HOME': prefix / 'cache',
    }.items()}
    (prefix / 'env.sh').write_text(''.join(f'export {key}={shlex.quote(value)}\n' for key, value in env.items())
                                  + f'export PATH={shlex.quote(":".join(paths))}:"$PATH"\n')
    (prefix / 'bin').mkdir(exist_ok=True)
    for name, executable in {'R': root / 'usr/bin/R', 'Rscript': root / 'usr/bin/Rscript', 'chromium': Path(env['CHROMIUM_PATH'])}.items():
        wrapper = prefix / 'bin' / name
        wrapper.write_text('#!/bin/sh\nset -e\n. ' + shlex.quote(str(prefix / 'env.sh')) + '\nexec ' + shlex.quote(str(executable)) + ' "$@"\n')
        wrapper.chmod(0o755)
    source = prefix / 'r/cran-repo/src/contrib'
    source.mkdir(parents=True, exist_ok=True)
    for pin in pins['rPackages']:
        fetch(pin['urls'], source / pin['file'], pin['sha256'])
    child_env = {**os.environ, **env, 'PATH': ':'.join(paths) + ':' + os.environ.get('PATH', ''), 'USE_BUNDLED_LIBUV': '1'}
    code = '''
args <- commandArgs(TRUE)
repo <- args[1]
tools::write_PACKAGES(file.path(repo, "src/contrib"), type="source")
options(repos=c(CRAN=paste0("file://", repo)), Ncpus=2L)
available <- available.packages()
installed <- installed.packages()
needed <- rownames(available)[vapply(rownames(available), function(p) {
  !p %in% rownames(installed) || installed[p,"Version"] != available[p,"Version"]
}, logical(1))]
if(length(needed)) install.packages(needed, lib=Sys.getenv("R_LIBS_USER"))
installed <- installed.packages()
stopifnot(getRversion()==args[2], requireNamespace("knitr"), requireNamespace("rmarkdown"), requireNamespace("Matrix"))
stopifnot(all(vapply(rownames(available), function(p) {
  p %in% rownames(installed) && installed[p,"Version"] == available[p,"Version"]
}, logical(1))))
cat("Pinned R rendering dependencies verified\\n")
'''
    run([prefix / 'bin/Rscript', '--vanilla', '-e', code, source.parent.parent, pins['rVersion']], env=child_env)
    for name, executable in {'node': prefix / 'node/bin/node', 'chromium': Path(env['CHROMIUM_PATH']), 'quarto': prefix / 'quarto/opt/quarto/bin/quarto'}.items():
        output = subprocess.check_output([str(executable), '--version'], text=True, env=child_env)
        require(pins[name]['version'] in output, f'Unexpected installed {name} version: {output}')
        print(output.strip(), flush=True)
    data = {'fingerprint': fingerprint, 'env': env, 'paths': paths, 'node': str(prefix / 'node/bin/node')}
    temporary = receipt.with_suffix('.tmp')
    temporary.write_text(json.dumps(data, indent=2) + '\n')
    temporary.replace(receipt)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--prefix', required=True)
    parser.add_argument('--manifest', default=str(Path(__file__).with_name('runtime.lock.json')))
    args = parser.parse_args()
    provision(Path(args.prefix).resolve(), Path(args.manifest).resolve())

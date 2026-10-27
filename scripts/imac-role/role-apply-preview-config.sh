#!/bin/sh
# role-apply-preview-config.sh — install the deployment-owned preview config
# into the running preview store's config directory, without stopping or
# restarting any listener.
#
# Why this file exists: role-start.sh installs both deployments' configs at
# boot and refuses to run while any role pidfile is live, and role-stop.sh
# stops every listener, testing included. So a change to the deployment-owned
# preview config had no supported way to reach the RUNNING preview store —
# whose promotion-source lookup rereads its daemon.yaml on every request, so
# for that lookup publishing the file into the config directory takes effect
# immediately. Settings read once at startup (the server.yaml settings, and
# every startup-captured daemon.yaml value) take effect at the next boot.
# This is that path, and it
# is preview-only by construction: it copies only the imac-preview deployment
# files, into only the preview store's config directory. It never reads or
# writes the testing config, never touches a pidfile or a port, and starts,
# stops, or signals nothing.
#
# Versioned at scripts/imac-role/role-apply-preview-config.sh; installed to
# ~/apps/tlda/bin/ by copying. Edit in the repo and reinstall, never fork on
# the box.
set -u

ROLE="$HOME/apps/tlda"
DATA="$ROLE/data"
node "$ROLE/checkout/shared/teaching-guard.mjs" config-apply "$@" || exit 1

for f in server.yaml daemon.yaml; do
  src="$ROLE/config/deployments/imac-preview/$f"
  dst="$DATA/preview-store/config/$f"
  if [ ! -f "$src" ]; then
    echo "role-apply-preview-config: FATAL: $src is missing" >&2
    exit 1
  fi
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    echo "role-apply-preview-config: $f already current"
    continue
  fi
  # Publish through a rename: the running server rereads this file per
  # request, so a reader must never observe a half-written copy.
  if ! cp "$src" "$dst.new"; then
    echo "role-apply-preview-config: FATAL: could not stage $dst.new" >&2
    rm -f "$dst.new"
    exit 1
  fi
  if ! cmp -s "$src" "$dst.new"; then
    echo "role-apply-preview-config: FATAL: $dst.new differs from $src after copy" >&2
    rm -f "$dst.new"
    exit 1
  fi
  if ! mv "$dst.new" "$dst"; then
    echo "role-apply-preview-config: FATAL: could not publish $dst" >&2
    rm -f "$dst.new"
    exit 1
  fi
  echo "role-apply-preview-config: installed $f"
done
echo "role-apply-preview-config: preview config current; no listener was touched"

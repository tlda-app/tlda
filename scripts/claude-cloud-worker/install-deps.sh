#!/bin/bash
# Installs the npm dependencies join.mjs and the MCP server import, into a
# tlda checkout:
#
#   install-deps.sh <checkout>               install
#   install-deps.sh --if-needed <checkout>   install unless the last complete
#                                            install was of this package-lock.json
#
# Prints `installed` or `current`. Run by setup.sh, and by update-checkout.sh at
# every session start. A complete install (npm ci, patches, native rebuild)
# ends by writing the lockfile's hash to node_modules/.tlda-deps-installed;
# npm ci empties node_modules first, so an install that fails leaves no
# marker, and the next --if-needed run installs again.
#
# Lifecycle scripts are skipped because the root prepare script builds the web
# client, which the MCP server does not use and which aborts in the cloud
# container. What the MCP server does need from them is run explicitly: the
# root postinstall's patches, and better-sqlite3's native addon.
#
# @tldraw/editor is a git dependency on the tldraw fork, a commit that already
# ships its built dist-cjs/dist-esm. npm still "prepares" a git dependency
# with a build or prepack script by running a nested install of its
# devDependencies, and that install crashes in the cloud container.
# _PACOTE_NO_PREPARE_ (npm's fetcher reads it: resolved specs, one per line)
# names the fork's spec, read from the lockfile so it follows the pin.
set -euo pipefail
if_needed=0
[ "${1:-}" = --if-needed ] && { if_needed=1; shift; }
cd "$1"
MARKER=node_modules/.tlda-deps-installed
want=$(git hash-object package-lock.json)
if [ "$if_needed" = 1 ] && [ "$(cat "$MARKER" 2>/dev/null)" = "$want" ]; then
  echo current
  exit 0
fi
rm -f "$MARKER"
FORK=$(node -p 'require("./package-lock.json").packages["node_modules/@tldraw/editor"].resolved')
_PACOTE_NO_PREPARE_="$FORK" npm ci --ignore-scripts --no-audit --no-fund >&2
npx patch-package --error-on-fail >&2
npm rebuild better-sqlite3 >&2
printf '%s\n' "$want" > "$MARKER"
echo installed

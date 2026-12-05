#!/bin/bash
# Installs the npm dependencies join.mjs and the MCP server import, into the
# tlda checkout given as $1. Run by setup.sh, and by update-checkout.sh when an
# update changes package-lock.json.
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
cd "$1"
FORK=$(node -p 'require("./package-lock.json").packages["node_modules/@tldraw/editor"].resolved')
_PACOTE_NO_PREPARE_="$FORK" npm ci --ignore-scripts --no-audit --no-fund
npx patch-package --error-on-fail
npm rebuild better-sqlite3

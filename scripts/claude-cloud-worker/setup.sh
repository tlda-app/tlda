#!/bin/bash
# Turns a Claude cloud environment into a tlda worker environment. Run it from
# the environment's setup script, which is cached, so this runs once per cache
# build rather than per session. Writes user-scope Claude Code configuration,
# and the tlda MCP server at local scope for this repository; nothing in it
# holds a secret. See docs/claude-cloud-workers.md.
#
#   bash scripts/claude-cloud-worker/setup.sh
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
HOOK="$HOME/.claude/hooks/tlda-tailnet.sh"
SETTINGS="$HOME/.claude/settings.json"
PROXY=http://localhost:1055

# The document toolchain (TeX, Quarto, R, elan), so a worker can build and
# render projects as the server image does. See toolchain.sh.
bash "$REPO/scripts/claude-cloud-worker/toolchain.sh"

# join.mjs and the MCP server it starts import the repo's npm dependencies.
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
FORK=$(cd "$REPO" && node -p 'require("./package-lock.json").packages["node_modules/@tldraw/editor"].resolved')
(cd "$REPO" && _PACOTE_NO_PREPARE_="$FORK" npm ci --ignore-scripts --no-audit --no-fund && npx patch-package --error-on-fail && npm rebuild better-sqlite3)

# The image's headless shell under the revision Playwright expects; the
# SessionStart hook repeats this for each fresh clone. See headless-shell-link.mjs.
node "$REPO/scripts/claude-cloud-worker/headless-shell-link.mjs" "$REPO" || true

# The installed hook runs the repository's copy, which is cloned fresh for
# every session: this script's output is cached with the environment and
# rebuilt only when the environment's setup script changes or after about seven
# days, so a copy of the hook installed here would keep running an old version.
mkdir -p "$(dirname "$HOOK")"
cat > "$HOOK" <<HOOK_EOF
#!/bin/bash
HOOK_SOURCE="$REPO/scripts/claude-cloud-worker/tailnet-hook.sh"
[ -f "\$HOOK_SOURCE" ] || exit 0
exec bash "\$HOOK_SOURCE"
HOOK_EOF
chmod 0755 "$HOOK"

# Merge the SessionStart hook without disturbing other user settings.
node --input-type=module - "$SETTINGS" "$HOOK" "$REPO/scripts/claude-cloud-worker/turn-hook.mjs" "$(command -v node)" <<'EOF'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const [file, hook, turnHook, node] = process.argv.slice(2)
const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
const groups = (settings.hooks ??= {}).SessionStart ??= []
if (!groups.some(group => group.hooks?.some(entry => entry.command === hook))) {
  groups.push({ hooks: [{ type: 'command', command: hook }] })
}
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const command = `HTTPS_PROXY=http://localhost:1055 https_proxy=http://localhost:1055 HTTP_PROXY=http://localhost:1055 http_proxy=http://localhost:1055 NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 ${quote(node)} --use-env-proxy ${quote(turnHook)}`
for (const event of ['UserPromptSubmit', 'Stop']) {
  const entries = settings.hooks[event] ??= []
  if (!entries.some(group => group.hooks?.some(entry => entry.command === command))) entries.push({ hooks: [{ type: 'command', command, timeout: 15 }] })
}
writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
EOF

# join.mjs reads TLDA_FLEET_SERVER and TLDA_CLOUD_MACHINE from the environment
# and joins the fleet as an ordinary agent under the session's own id.
# Only its proxy is fixed here: it talks to the tailnet
# server alone, through tailscaled, not through the sandbox's egress proxy.
TLDA_MCP=(
  -e NODE_USE_ENV_PROXY=1
  -e HTTPS_PROXY="$PROXY" -e https_proxy="$PROXY"
  -e HTTP_PROXY="$PROXY" -e http_proxy="$PROXY"
  -e NO_PROXY=localhost,127.0.0.1 -e no_proxy=localhost,127.0.0.1
  -- "$(command -v node)" "$REPO/scripts/claude-cloud-worker/join.mjs"
)
claude mcp remove tlda --scope user >/dev/null 2>&1 || true
claude mcp add tlda --scope user "${TLDA_MCP[@]}"
# The repository's .mcp.json declares its own `tlda` server for local work,
# `tlda mcp` from the installed CLI. In a session whose project is this
# repository, that project entry shadows the user-scope one, and the cloud has
# no `tlda` CLI: from 2026-10-26, when .mcp.json became a real file, the server
# failed with "Executable not found in $PATH" and launched sessions never
# joined (seen 2026-11-11). Local scope outranks project scope, so the worker's
# server is also registered there for the repository.
(cd "$REPO" && { claude mcp remove tlda --scope local >/dev/null 2>&1 || true; } && claude mcp add tlda --scope local "${TLDA_MCP[@]}")

echo "tlda cloud worker: SessionStart hook at $HOOK; MCP server 'tlda' runs $REPO/scripts/claude-cloud-worker/join.mjs"

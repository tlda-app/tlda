#!/usr/bin/env bash
# Setup script for a Muse Code cloud worker container / VM.
#
# Configures the container so Muse Code starts with the ordinary tlda MCP
# server via scripts/muse-cloud-worker/join.mjs, joining the fleet over the
# tailnet under a deterministic session-scoped identity.
#
# Environment variables read during setup:
#   TLDA_FLEET_SERVER       (required) e.g. https://tlda.example.ts.net
#   TLDA_CLOUD_MACHINE      (required) machine key in server.yaml cloudMachines
#   TLDA_CLOUD_ENV          (optional) defaults to "cloud"
#   TLDA_REPO_ROOT          (optional) path to tlda checkout; defaults to repo containing this script
#   MUSE_CLOUD_SESSION_ID   (optional at setup time; required at MCP launch if no state-dir session exists)
#   MUSE_MODEL              (optional) defaults to "muse-spark-1.3-contributor"
#   XDG_CONFIG_HOME         (optional) defaults to "$HOME/.config"
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="${TLDA_REPO_ROOT:-$DEFAULT_REPO_ROOT}"

if [ -z "${TLDA_FLEET_SERVER:-}" ]; then
  echo "tlda muse-cloud setup: TLDA_FLEET_SERVER is not set (e.g. https://tlda.example.ts.net)" >&2
  exit 1
fi
if [ -z "${TLDA_CLOUD_MACHINE:-}" ]; then
  echo "tlda muse-cloud setup: TLDA_CLOUD_MACHINE is not set (must match server.yaml cloudMachines)" >&2
  exit 1
fi

JOIN_SCRIPT="$REPO_ROOT/scripts/muse-cloud-worker/join.mjs"
if [ ! -f "$JOIN_SCRIPT" ]; then
  echo "tlda muse-cloud setup: join.mjs not found at $JOIN_SCRIPT" >&2
  exit 1
fi

# 1. Bring up the tailnet if TS_AUTHKEY is present and tailscaled is not yet running.
if [ -n "${TS_AUTHKEY:-}" ] && [ -x "$SCRIPT_DIR/tailnet-hook.sh" ]; then
  "$SCRIPT_DIR/tailnet-hook.sh"
fi

# 2. Ensure a session ID is persisted if the container has not set MUSE_CLOUD_SESSION_ID.
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
MUSE_CONFIG_DIR="$CONFIG_HOME/muse"
TLDA_MUSE_DIR="$CONFIG_HOME/tlda-muse-cloud"
mkdir -p "$MUSE_CONFIG_DIR" "$TLDA_MUSE_DIR"
chmod 700 "$TLDA_MUSE_DIR"

SESSION_ID_FILE="$TLDA_MUSE_DIR/session-id"
if [ -n "${MUSE_CLOUD_SESSION_ID:-}" ]; then
  printf '%s\n' "$MUSE_CLOUD_SESSION_ID" > "$SESSION_ID_FILE"
elif [ -n "${MUSE_SESSION_ID:-}" ]; then
  printf '%s\n' "$MUSE_SESSION_ID" > "$SESSION_ID_FILE"
elif [ ! -s "$SESSION_ID_FILE" ]; then
  node -e 'const { randomUUID } = require("node:crypto"); process.stdout.write(randomUUID() + "\n")' > "$SESSION_ID_FILE"
fi
chmod 600 "$SESSION_ID_FILE"

# 3. Merge mcpServers.tlda into $XDG_CONFIG_HOME/muse/settings.json without
#    clobbering existing settings or copying credentials.
SETTINGS_PATH="$MUSE_CONFIG_DIR/settings.json"
REPO_ROOT="$REPO_ROOT" \
JOIN_SCRIPT="$JOIN_SCRIPT" \
SETTINGS_PATH="$SETTINGS_PATH" \
SESSION_ID_FILE="$SESSION_ID_FILE" \
node <<'EOF'
const fs = require('node:fs')

const settingsPath = process.env.SETTINGS_PATH
let settings = {}
if (fs.existsSync(settingsPath)) {
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  } catch (err) {
    console.error(`tlda muse-cloud setup: existing ${settingsPath} is not valid JSON: ${err.message}`)
    process.exit(1)
  }
}

if (!settings.provider) settings.provider = 'meta'
if (!settings.model) settings.model = process.env.MUSE_MODEL || 'muse-spark-1.3-contributor'
if (!settings.mcpServers || typeof settings.mcpServers !== 'object' || Array.isArray(settings.mcpServers)) {
  settings.mcpServers = {}
}

const mcpEnv = {
  TLDA_FLEET_SERVER: process.env.TLDA_FLEET_SERVER.trim().replace(/\/+$/, ''),
  TLDA_CLOUD_MACHINE: process.env.TLDA_CLOUD_MACHINE.trim(),
  TLDA_CLOUD_ENV: (process.env.TLDA_CLOUD_ENV || 'cloud').trim(),
  TLDA_REPO_ROOT: process.env.REPO_ROOT,
  MUSE_SESSION_ID_FILE: process.env.SESSION_ID_FILE,
}
if (process.env.MUSE_CLOUD_SESSION_ID) {
  mcpEnv.MUSE_CLOUD_SESSION_ID = process.env.MUSE_CLOUD_SESSION_ID.trim()
}

settings.mcpServers.tlda = {
  type: 'stdio',
  command: 'node',
  args: [process.env.JOIN_SCRIPT],
  env: mcpEnv,
}

fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 })
console.error(`tlda muse-cloud setup: registered mcpServers.tlda in ${settingsPath}`)
EOF

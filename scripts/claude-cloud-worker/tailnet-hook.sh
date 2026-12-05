#!/bin/bash
# SessionStart hook for a Claude cloud session that works as a tlda fleet
# worker. Brings the tailnet up on every start and resume: the environment
# cache keeps files, never processes. Installed by setup.sh; a no-op anywhere
# the worker secrets are absent. See docs/claude-cloud-workers.md.
#
# Its stdout reaches the session as context, so it ends with one status line.
set -uo pipefail

# The image's headless shell under the revision this checkout's Playwright
# expects: see headless-shell-link.mjs. Reports on stderr only.
node "$(dirname "$0")/headless-shell-link.mjs" >/dev/null || true

# TS_AUTHKEY alone brings the tailnet up: the environment is set up before the
# server exists, so the server is found rather than configured (find-server.mjs),
# and TLDA_FLEET_SERVER, when set, overrides that. A session that deploys the
# server runs this script again afterwards.
[ "${CLAUDE_CODE_REMOTE:-}" = true ] && [ -n "${TS_AUTHKEY:-}" ] || exit 0

PROXY=localhost:1055
LOG=/tmp/tlda-tailnet.log
SESSION="${CLAUDE_CODE_REMOTE_SESSION_ID:-unknown}"
NODE_NAME="claude-$(printf '%s' "${SESSION##*_}" | tr 'A-Z' 'a-z' | tail -c 12)"

running() { tailscale status --json 2>/dev/null | grep -q '"BackendState": "Running"'; }

if ! running; then
  if ! pgrep -x tailscaled >/dev/null; then
    # Userspace: the sandbox does not grant a TUN device. In-memory state, so
    # no enrolled node is written to disk or into the environment cache.
    setsid nohup tailscaled --tun=userspace-networking --state=mem: \
      --socks5-server="$PROXY" --outbound-http-proxy-listen="$PROXY" \
      >>"$LOG" 2>&1 </dev/null &
  fi
  for _ in $(seq 1 30); do tailscale status --json >/dev/null 2>&1 && break; sleep 0.5; done
  tailscale up --authkey="$TS_AUTHKEY" --hostname="$NODE_NAME" --timeout=45s >>"$LOG" 2>&1
fi

if ! running; then
  echo "tlda tailnet: DOWN at $(date -u +%H:%M:%SZ); tailscaled did not reach Running. Last log lines: $(tail -3 "$LOG" 2>/dev/null | tr '\n' ' ')"
  exit 0
fi

ADDRESS=$(tailscale ip -4 2>/dev/null | head -1)
if ! SERVER=$(NODE_USE_ENV_PROXY=1 HTTPS_PROXY="http://$PROXY" https_proxy="http://$PROXY" NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
    node "$(dirname "$0")/find-server.mjs" 2>/tmp/tlda-find-server.err); then
  echo "tlda tailnet: up as $NODE_NAME ($ADDRESS) via $PROXY; $(cat /tmp/tlda-find-server.err)"
  exit 0
fi
HEALTH=$(curl -sS -m 15 --noproxy '' --proxy "http://$PROXY" "$SERVER/api/health" 2>&1)
echo "tlda tailnet: up as $NODE_NAME ($ADDRESS) via $PROXY; $SERVER/api/health at $(date -u +%H:%M:%SZ): $HEALTH"

# Whether the tlda MCP server can join, said here: when it cannot, Claude Code
# shows only "Connection closed". See checkJoin in join.mjs.
TLDA_FLEET_SERVER="$SERVER" NODE_USE_ENV_PROXY=1 HTTPS_PROXY="http://$PROXY" https_proxy="http://$PROXY" HTTP_PROXY="http://$PROXY" http_proxy="http://$PROXY" NO_PROXY=localhost,127.0.0.1 no_proxy=localhost,127.0.0.1 \
  node "$(dirname "$0")/join.mjs" --check 2>&1 | tail -1

# The app lane's guidance surface: see install-app-surface.sh.
TLDA_FLEET_SERVER="$SERVER" PROXY="$PROXY" bash "$(dirname "$0")/install-app-surface.sh"

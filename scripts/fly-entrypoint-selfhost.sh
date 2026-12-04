#!/bin/sh
# fly-entrypoint-selfhost.sh — single-machine self-hosted tlda on Fly.io behind
# Tailscale (`tailscale serve` HTTPS inside your own tailnet; no public HTTP port).
#
# Starts on one Fly machine with a persistent volume at /data (override via
# TLDA_PERSIST_DIR):
#   1. Tailscale (`tailscaled` + `tailscale up` + `tailscale serve --https=443`)
#   2. `tlda config init` (idempotent starter daemon.yaml, server.yaml, broker conf)
#   3. Loopback NATS JetStream broker (`nats-server`)
#   4. `server/unified-server.mjs` (same-origin viewer + API + WS + `/nats`)
#   5. `bin/fleet-daemon.mjs` (loopback env, watching the Fly machine)
set -eu

APP_DIR="${TLDA_APP_DIR:-/app}"
PERSIST="${TLDA_PERSIST_DIR:-/data}"
PORT="${PORT:-5176}"
TS_HOSTNAME="${TS_HOSTNAME:-${FLY_APP_NAME:-tlda}}"

mkdir -p "$PERSIST/config" "$PERSIST/projects" "$PERSIST/data" "$PERSIST/uploads" "$PERSIST/tailscale"

export TLDA_CONFIG_DIR="$PERSIST/config"
export TLDA_FLEET_DB="$PERSIST/config/fleet.db"
export PROJECTS_DIR="$PERSIST/projects"
export TLDA_UPLOAD_DIR="$PERSIST/uploads"
export PORT
unset TLDA_ENV

cleanup() {
  [ -n "${DAEMON_PID:-}" ] && kill "$DAEMON_PID" 2>/dev/null || true
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true
  [ -n "${NATS_PID:-}" ] && kill "$NATS_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Keep ~/.config/tlda pointed at the persistent volume when running in container.
if [ "${TLDA_SELFHOST_SKIP_HOME_LINK:-0}" != "1" ]; then
  mkdir -p "${HOME:-/root}/.config"
  if [ -e "${HOME:-/root}/.config/tlda" ] && [ ! -L "${HOME:-/root}/.config/tlda" ]; then
    rm -rf "${HOME:-/root}/.config/tlda"
  fi
  ln -sfn "$PERSIST/config" "${HOME:-/root}/.config/tlda"
fi

# Configure a stable non-human git identity for browser-originated source commits.
if ! git config --global user.name >/dev/null 2>&1; then
  git config --global user.name "${TLDA_GIT_USER_NAME:-tlda-host}"
fi
if ! git config --global user.email >/dev/null 2>&1; then
  git config --global user.email "${TLDA_GIT_USER_EMAIL:-tlda-host@local}"
fi

# 1. Join the owner's tailnet (unless skipped for local/CI tests).
TS_SOCKET="${TS_SOCKET:-/var/run/tailscale/tailscaled.sock}"
TS_DNS_NAME=""
if [ "${TLDA_SELFHOST_SKIP_TAILSCALE:-0}" != "1" ]; then
  mkdir -p "$(dirname "$TS_SOCKET")"
  tailscaled \
    --state="$PERSIST/tailscale/tailscaled.state" \
    --socket="$TS_SOCKET" \
    --tun=userspace-networking &

  i=0
  until tailscale --socket="$TS_SOCKET" status >/dev/null 2>&1 || [ "$i" -ge 30 ]; do
    i=$((i + 1))
    sleep 0.5
  done

  if [ -n "${TS_AUTHKEY:-}" ]; then
    echo "[selfhost] joining tailnet as '$TS_HOSTNAME' with TS_AUTHKEY"
    tailscale --socket="$TS_SOCKET" up --authkey="$TS_AUTHKEY" --hostname="$TS_HOSTNAME" --accept-dns=false --timeout=45s
  else
    echo "[selfhost] rejoining tailnet as '$TS_HOSTNAME' from persisted state"
    tailscale --socket="$TS_SOCKET" up --hostname="$TS_HOSTNAME" --accept-dns=false --timeout=45s
  fi

  tailscale --socket="$TS_SOCKET" serve --bg --https=443 "http://127.0.0.1:$PORT"

  TS_DNS_NAME="$(tailscale --socket="$TS_SOCKET" status --json | node -e '
    const fs = require("fs");
    try {
      const s = JSON.parse(fs.readFileSync(0, "utf8"));
      const d = (s && s.Self && s.Self.DNSName || "").replace(/\.$/, "");
      if (d) process.stdout.write(d);
    } catch {}
  ')"
  if [ -n "$TS_DNS_NAME" ]; then
    echo "[selfhost] tailnet URL: https://$TS_DNS_NAME/"
  else
    echo "[selfhost] WARN: could not read Self.DNSName from tailscale status" >&2
  fi
fi

# 2. Idempotent first-run config + broker files on the persistent volume.
node "$APP_DIR/cli/tlda.mjs" config init

PUBLIC_ORIGIN="${TLDA_PUBLIC_ORIGIN:-}"
if [ -z "$PUBLIC_ORIGIN" ] && [ -n "$TS_DNS_NAME" ]; then
  PUBLIC_ORIGIN="https://$TS_DNS_NAME"
fi
if [ -z "$PUBLIC_ORIGIN" ]; then
  PUBLIC_ORIGIN="http://127.0.0.1:$PORT"
fi

TLDA_PUBLIC_ORIGIN="$PUBLIC_ORIGIN" \
TLDA_MACHINE_ID="$TS_HOSTNAME" \
PORT="$PORT" \
  node "$APP_DIR/scripts/configure-selfhost-fly.mjs"

# 3. Start loopback NATS JetStream broker from the persisted config.
BROKER_CONF="$TLDA_CONFIG_DIR/broker/nats-server.conf"
BROKER_PASS_FILE="$TLDA_CONFIG_DIR/broker/password"
BROKER_PASS="${TLDA_BROKER_PASSWORD:-}"
if [ -f "$BROKER_PASS_FILE" ] && [ -z "$BROKER_PASS" ]; then
  BROKER_PASS="$(tr -d '\r\n' < "$BROKER_PASS_FILE")"
fi

NATS_BIN="${NATS_SERVER:-nats-server}"
if [ -f "$BROKER_CONF" ]; then
  echo "[selfhost] starting nats-server ($NATS_BIN -c $BROKER_CONF)"
  "$NATS_BIN" -c "$BROKER_CONF" >> "$TLDA_CONFIG_DIR/broker/nats-server.log" 2>&1 &
  NATS_PID=$!
else
  echo "[selfhost] FATAL: missing broker config $BROKER_CONF" >&2
  exit 1
fi

# Wait briefly for NATS loopback ports to accept connections.
node -e '
  const fs = require("fs");
  const net = require("net");
  const conf = fs.readFileSync(process.argv[1], "utf8");
  const ports = [...conf.matchAll(/listen:\s*127\.0\.0\.1:(\d+)/g)].map(m => Number(m[1]));
  const check = p => new Promise(res => {
    const s = net.createConnection({ host: "127.0.0.1", port: p });
    s.once("connect", () => { s.destroy(); res(true); });
    s.once("error", () => res(false));
  });
  (async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const ok = await Promise.all(ports.map(check));
      if (ports.length && ok.every(Boolean)) process.exit(0);
      await new Promise(r => setTimeout(r, 100));
    }
    console.error("[selfhost] nats-server did not listen on ports", ports);
    process.exit(1);
  })();
' "$BROKER_CONF"

# 4. Start unified-server in background, wait for /api/health, then start the
#    in-container fleet-daemon on the loopback env and supervise the server.
echo "[selfhost] starting unified-server on 127.0.0.1:$PORT (public=$PUBLIC_ORIGIN)"
TLDA_BROKER_PASSWORD="$BROKER_PASS" node "$APP_DIR/server/unified-server.mjs" --i-am-tlda-cli &
SERVER_PID=$!

node -e '
  const port = process.argv[1];
  const pid = Number(process.argv[2]);
  const url = `http://127.0.0.1:${port}/api/health`;
  (async () => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch {
        console.error("[selfhost] unified-server exited before becoming healthy");
        process.exit(1);
      }
      try {
        const res = await fetch(url);
        if (res.ok) process.exit(0);
      } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    console.error("[selfhost] unified-server did not become healthy at", url);
    process.exit(1);
  })();
' "$PORT" "$SERVER_PID"

echo "[selfhost] starting fleet-daemon (env=loopback)"
TLDA_ENV=loopback node "$APP_DIR/bin/fleet-daemon.mjs" >> "$TLDA_CONFIG_DIR/fleet-daemon.loopback.log" 2>&1 &
DAEMON_PID=$!

echo "[selfhost] ready — open $PUBLIC_ORIGIN/ from any device on your tailnet"
if [ -n "${TLDA_FRONTEND_URL:-}" ]; then
  FRONTEND_BASE="${TLDA_FRONTEND_URL%/}/"
  echo "[selfhost] relay frontend URL: ${FRONTEND_BASE}?server=${PUBLIC_ORIGIN}"
fi
wait "$SERVER_PID"
STATUS=$?
cleanup
exit "$STATUS"

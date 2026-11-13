#!/usr/bin/env bash
# Bring up userspace Tailscale inside a Muse cloud worker container if it is
# not already running, then verify reachability of $TLDA_FLEET_SERVER.
#
# Idempotent: safe to run from container entrypoint, setup.sh, or a session
# start hook.
set -euo pipefail

SOCK="/tmp/tailscaled.sock"
STATE="/tmp/tailscaled.state"
LOG="/tmp/tailscaled.log"
HOSTNAME_TAG="${TS_HOSTNAME:-muse-cloud-${TLDA_CLOUD_MACHINE:-worker}}"

if ! command -v tailscale >/dev/null 2>&1 || ! command -v tailscaled >/dev/null 2>&1; then
  echo "tlda muse-cloud tailnet-hook: tailscale/tailscaled not installed; skipping tailnet bringup" >&2
  exit 0
fi

if ! tailscale --socket="$SOCK" status >/dev/null 2>&1; then
  if [ -z "${TS_AUTHKEY:-}" ]; then
    echo "tlda muse-cloud tailnet-hook: tailscaled is not running and TS_AUTHKEY is unset" >&2
    exit 1
  fi
  nohup tailscaled --tun=userspace-networking --state="$STATE" --socket="$SOCK" >"$LOG" 2>&1 &
  for _ in $(seq 1 30); do
    [ -S "$SOCK" ] && break
    sleep 0.2
  done
  tailscale --socket="$SOCK" up --authkey="$TS_AUTHKEY" --hostname="$HOSTNAME_TAG" --accept-dns=true
fi

# Ensure outbound HTTPS from Node/curl uses Tailscale's local proxy if userspace
# networking is active and no kernel tun device is present.
if [ -n "${TLDA_FLEET_SERVER:-}" ]; then
  for _ in $(seq 1 20); do
    if curl -fsSL --max-time 3 "${TLDA_FLEET_SERVER%/}/api/health" >/dev/null 2>&1; then
      exit 0
    fi
    sleep 0.5
  done
  echo "tlda muse-cloud tailnet-hook: warning: ${TLDA_FLEET_SERVER%/}/api/health did not respond within 10s" >&2
fi

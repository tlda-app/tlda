#!/bin/sh
# role-stop.sh — stop the iMac role (loops + children; data untouched).
# Reports stopped only once the old listeners are down and every role port is
# released, so a subsequent start boots onto free ports instead of
# crash-looping EADDRINUSE. Exits 1 naming the holder if a port stays bound.
#
# Versioned at scripts/imac-role/role-stop.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u
ROLE="$HOME/apps/tlda"
ROLE_PORTS="4222 4223 5176 5179 5180 5181 7711 8180"
. "$ROLE/bin/role-ports.sh" || { echo "role-stop: FATAL: $ROLE/bin/role-ports.sh is missing" >&2; exit 1; }
for pidfile in "$ROLE"/run/*.pid "$ROLE"/run/*.child.pid; do
  [ -e "$pidfile" ] || continue
  kill "$(cat "$pidfile")" 2>/dev/null || true
  rm -f "$pidfile"
done
sleep 1
pkill -f "unified-server.mjs --i-am-tlda-cli" 2>/dev/null || true
pkill -f "serve-static-dir.mjs" 2>/dev/null || true
pkill -f "bin/build-executor.mjs" 2>/dev/null || true
pkill -f "bin/deepgram-runtime/deepgram-sdk-bridge.mjs" 2>/dev/null || true
pkill -f "nats-server -c $ROLE/data/broker/nats-server.conf" 2>/dev/null || true
# shellcheck disable=SC2086
if ! wait_for_ports_free 10 $ROLE_PORTS; then
  echo "role-stop: TERM did not release every port; SIGKILLing holders" >&2
  # shellcheck disable=SC2086
  kill_port_holders $ROLE_PORTS
  # shellcheck disable=SC2086
  wait_for_ports_free 10 $ROLE_PORTS || exit 1
fi
echo "role-stop: stopped; ports released ($ROLE_PORTS)"

#!/bin/sh
# role-status.sh — what the iMac role is doing right now.
#
# Versioned at scripts/imac-role/role-status.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u
ROLE="$HOME/apps/tlda"
export PATH="$ROLE/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PREVIEW_BROKER=$(cd "$ROLE/checkout" && TLDA_CONFIG_DIR="$ROLE/data/preview-store/config" node --input-type=module <<'NODE'
import { loadServerConfig } from './shared/config.mjs'
try { console.log(loadServerConfig().broker ? '1' : '0') }
catch { console.error('role-status: preview server configuration could not be read'); process.exit(1) }
NODE
) || exit 1
# The loops are the ones role-start.sh launched: each wrote run/<name>.pid. A
# hand-kept list here fell behind it (preview-integration was never shown).
NAMES=$(for pidfile in "$ROLE"/run/*.pid; do case "$pidfile" in (*.child.pid) ;; (*) [ -e "$pidfile" ] && basename "$pidfile" .pid ;; esac; done)
for name in $NAMES; do
  if [ -f "$ROLE/run/$name.pid" ] && kill -0 "$(head -n 1 "$ROLE/run/$name.pid")" 2>/dev/null; then
    loop="loop live"
  else
    loop="loop DEAD"
  fi
  if [ -f "$ROLE/run/$name.child.pid" ] && kill -0 "$(head -n 1 "$ROLE/run/$name.child.pid")" 2>/dev/null; then
    child="child live"
  else
    child="child DEAD"
  fi
  echo "$name: $loop, $child"
done
echo "---"
for target in "testing:5176:/api/health" "preview:5179:/api/health" "static:5180:/" "executor:7711:/health"; do
  name="${target%%:*}"; rest="${target#*:}"; port="${rest%%:*}"; path="${rest#*:}"
  if out=$(curl -fsS -m 5 "http://127.0.0.1:${port}${path}" 2>&1); then
    echo "$name : up — $(echo "$out" | head -c 120)"
  else
    echo "$name : DOWN ($(echo "$out" | head -c 150))"
  fi
done
# The bridge speaks WebSocket only; a listening loopback port is what can be
# checked without a client. Deepgram reachability is proven by a real session.
if nc -z -G 3 127.0.0.1 4222 2>/dev/null && nc -z -G 3 127.0.0.1 4223 2>/dev/null; then
  echo "broker : listening on 127.0.0.1:4222 and :4223"
else
  echo "broker : DOWN (not listening on both 127.0.0.1:4222 and :4223)"
fi
if [ "$PREVIEW_BROKER" = 1 ]; then
  if nc -z -G 3 127.0.0.1 4224 2>/dev/null && nc -z -G 3 127.0.0.1 4225 2>/dev/null; then
    echo "preview-broker : listening on 127.0.0.1:4224 and :4225"
  else
    echo "preview-broker : DOWN (not listening on both 127.0.0.1:4224 and :4225)"
  fi
fi
if nc -z -G 3 127.0.0.1 8180 2>/dev/null; then
  echo "voice : listening on 127.0.0.1:8180"
else
  echo "voice : DOWN (nothing listening on 127.0.0.1:8180)"
fi

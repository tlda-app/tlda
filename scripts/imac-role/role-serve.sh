#!/bin/sh
# role-serve.sh — publish the iMac role on the tailnet (idempotent).
# 443 testing (and /voice, the Deepgram bridge), 8443 preview store, 10000 preview files. Tailnet-only by
# ruling (Skip, 2026-09-28: "none of this shit is external") — no Funnel,
# no public DNS, no policy grant. Executor + receiver stay loopback-only;
# their only clients are on this machine.
#
# Versioned at scripts/imac-role/role-serve.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u
TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
"$TS" serve --bg --https=443 "http://127.0.0.1:5176" || exit 1
"$TS" serve --bg --https=443 --set-path=/voice "http://127.0.0.1:8180" || exit 1
"$TS" serve --bg --https=8443 "http://127.0.0.1:5179" || exit 1
"$TS" serve --bg --https=10000 "http://127.0.0.1:5180" || exit 1
echo "--- serve status ---"
"$TS" serve status

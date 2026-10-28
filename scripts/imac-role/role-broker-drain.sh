#!/bin/sh
# role-broker-drain.sh — the broker's rollback gate, run by role-deploy.mjs
# between `role-stop.sh --keep-broker` and the full stop when the role moves to
# a release without a broker. Everything that writes to the broker is stopped
# by then, so what bin/broker-drain-check.mjs finds cannot change before the
# broker goes. It runs from the outgoing checkout, which still has the check.
# Exit non-zero refuses the cutover.
#
# Versioned at scripts/imac-role/role-broker-drain.sh; installed to
# ~/apps/tlda/bin/ by copying. Edit in the repo and reinstall, never fork on the box.
set -u
ROLE="$HOME/apps/tlda"
CHECKOUT="$ROLE/checkout"
DATA="$ROLE/data"
if [ ! -f "$CHECKOUT/bin/broker-drain-check.mjs" ]; then
  echo "role-broker-drain: FATAL: $CHECKOUT has no bin/broker-drain-check.mjs, so what the broker holds cannot be checked" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1091
. "$ROLE/config/imac.env"
set +a
# /usr/sbin and /sbin: macOS keeps lsof there, and every port check reads it
# (role-ports.sh). The same PATH in role-start, role-stop and role-broker-drain.
export PATH="$ROLE/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset TLDA_BROKER_PASSWORD
cd "$CHECKOUT" || exit 1
# The check logs in as the server; its password is read from its own file
# into the check's environment alone (role-start.sh).
BROKER_PASSWORD_FILE="$ROLE/config/secrets/TLDA_BROKER_PASSWORD"
if [ ! -f "$BROKER_PASSWORD_FILE" ] || [ -L "$BROKER_PASSWORD_FILE" ]; then
  echo "role-broker-drain: FATAL: $BROKER_PASSWORD_FILE is missing or not a regular file, so the broker cannot be checked" >&2
  exit 1
fi
TLDA_BROKER_PASSWORD=$(cat "$BROKER_PASSWORD_FILE") TLDA_CONFIG_DIR="$DATA/tlda-config" node bin/broker-drain-check.mjs || exit 1
# The kept pidfile identifies the outgoing preview broker, including a rollback
# to code that does not know how to start it. Do not discard its pending work.
if [ -f "$ROLE/run/preview-broker.child.pid" ]; then
  TLDA_BROKER_PASSWORD=$(cat "$BROKER_PASSWORD_FILE") TLDA_CONFIG_DIR="$DATA/preview-store/config" node bin/broker-drain-check.mjs || exit 1
fi

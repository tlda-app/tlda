#!/bin/sh
# role-stop.sh — stop the iMac role (loops + children; data untouched).
# Reports stopped only once the old listeners are down and every role port is
# released, so a subsequent start boots onto free ports instead of
# crash-looping EADDRINUSE. Exits 1 naming the holder if a port stays bound.
#
# It stops only its own role: the processes in the role's pidfiles, then
# whatever still listens on one of the role's ports and was started from the
# role (its working directory is inside the role or the role's checkout).
# Nothing is matched by name, so another tlda server on this machine — a
# preview, a sandbox, a second role — and any shell are left alone.
#
# Versioned at scripts/imac-role/role-stop.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u
# The role this copy is installed in: $ROLE/bin/role-stop.sh.
ROLE=$(cd "$(dirname "$0")/.." && pwd -P) || { echo "role-stop: FATAL: cannot resolve the role directory above $0" >&2; exit 1; }
. "$ROLE/bin/role-ports.sh" || { echo "role-stop: FATAL: $ROLE/bin/role-ports.sh is missing" >&2; exit 1; }
if [ -z "${ROLE_APP_PORTS:-}" ] || [ -z "${ROLE_BROKER_PORTS:-}" ]; then
  echo "role-stop: FATAL: $ROLE/bin/role-ports.sh does not define ROLE_APP_PORTS and ROLE_BROKER_PORTS; install role-ports.sh from the same checkout as this script" >&2
  exit 1
fi
# --keep-broker stops every writer and leaves the message broker running, so a
# rollback can check it holds nothing undelivered (role-broker-drain.sh) with
# nothing left to add to it. A plain stop follows.
KEEP_BROKER=""
ROLE_PORTS="$ROLE_APP_PORTS $ROLE_BROKER_PORTS"
if [ "${1:-}" = "--keep-broker" ]; then
  KEEP_BROKER=1
  ROLE_PORTS="$ROLE_APP_PORTS"
fi
CHECKOUT_REAL=$(cd "$ROLE/checkout" 2>/dev/null && pwd -P || echo "$ROLE/checkout")

for pidfile in "$ROLE"/run/*.pid "$ROLE"/run/*.child.pid; do
  [ -e "$pidfile" ] || continue
  case "$KEEP_BROKER:$pidfile" in 1:*/run/broker.pid|1:*/run/broker.child.pid) continue ;; esac
  kill "$(cat "$pidfile")" 2>/dev/null || true
  rm -f "$pidfile"
done
sleep 1

# role_listeners PORT... -> the PIDs listening on these ports that this role
# started: their working directory is inside the role or its checkout.
role_listeners() {
  for rs_port in "$@"; do
    for rs_pid in $(lsof -nP -t -iTCP:"$rs_port" -sTCP:LISTEN 2>/dev/null || true); do
      rs_cwd=$(lsof -a -p "$rs_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
      case "$rs_cwd" in
        "$ROLE"|"$ROLE"/*|"$CHECKOUT_REAL"|"$CHECKOUT_REAL"/*) echo "$rs_pid" ;;
      esac
    done
  done
}

# An orphan of this role (its pidfile lost) still holding a role port.
# shellcheck disable=SC2086
for pid in $(role_listeners $ROLE_PORTS); do kill "$pid" 2>/dev/null || true; done
# shellcheck disable=SC2086
if ! wait_for_ports_free 10 $ROLE_PORTS; then
  echo "role-stop: TERM did not release every port; SIGKILLing this role's holders" >&2
  # shellcheck disable=SC2086
  for pid in $(role_listeners $ROLE_PORTS); do kill -9 "$pid" 2>/dev/null || true; done
  # shellcheck disable=SC2086
  if ! wait_for_ports_free 10 $ROLE_PORTS; then
    echo "role-stop: a port of this role ($ROLE) is held by a process it did not start (working directory outside $ROLE and $CHECKOUT_REAL); it was left running" >&2
    exit 1
  fi
fi
echo "role-stop: stopped${KEEP_BROKER:+ (broker kept running)}; ports released ($ROLE_PORTS)"

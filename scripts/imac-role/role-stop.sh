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
REFUSED=""

# in_role PID -> exit 0 when the process's working directory is inside the
# role or its checkout: every process role-start launches runs from there.
in_role() {
  ir_cwd=$(lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  case "$ir_cwd" in
    "$ROLE"|"$ROLE"/*|"$CHECKOUT_REAL"|"$CHECKOUT_REAL"/*) return 0 ;;
  esac
  return 1
}

# age_s PID -> the process's age in seconds, from ps etime ([[dd-]hh:]mm:ss),
# which Linux and macOS both print.
age_s() {
  as_e=$(ps -o etime= -p "$1" 2>/dev/null | tr -d ' ')
  [ -n "$as_e" ] || return 1
  as_d=0
  case "$as_e" in *-*) as_d=${as_e%%-*}; as_e=${as_e#*-} ;; esac
  as_old_ifs=$IFS; IFS=:; set -- $as_e; IFS=$as_old_ifs
  case $# in
    3) echo $(( as_d * 86400 + ${1#0} * 3600 + ${2#0} * 60 + ${3#0} )) ;;
    2) echo $(( as_d * 86400 + ${1#0} * 60 + ${2#0} )) ;;
    *) return 1 ;;
  esac
}

# mtime_s FILE -> the file's modification time in epoch seconds (GNU stat, then BSD).
mtime_s() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null
}

# A pidfile's process is stopped only when it is this role's: a positive
# integer, alive, running from the role, and started no earlier than its
# pidfile was written (5s slack: the pidfile is written just after the spawn).
# Anything else is left alone and named, and the stop fails.
for pidfile in "$ROLE"/run/*.pid "$ROLE"/run/*.child.pid; do
  [ -e "$pidfile" ] || continue
  case "$KEEP_BROKER:$pidfile" in 1:*/run/broker.pid|1:*/run/broker.child.pid) continue ;; esac
  pid=$(head -c 32 "$pidfile" | tr -d ' \n')
  case "$pid" in
    ""|0*|*[!0-9]*)
      echo "role-stop: $pidfile holds '$pid', not a process id; nothing was signalled for it" >&2
      REFUSED=1; continue ;;
  esac
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$pidfile"
    continue
  fi
  if ! in_role "$pid"; then
    echo "role-stop: $pidfile names pid $pid, which is not running from this role ($ROLE or $CHECKOUT_REAL); it was left running and the pidfile kept" >&2
    REFUSED=1; continue
  fi
  age=$(age_s "$pid") || age=""
  written=$(mtime_s "$pidfile") || written=""
  if [ -z "$age" ] || [ -z "$written" ] || [ $(( $(date +%s) - age )) -lt $(( written - 5 )) ]; then
    echo "role-stop: $pidfile names pid $pid, which started before the pidfile was written (age ${age:-unknown}s, pidfile written at ${written:-unknown}); it was left running and the pidfile kept" >&2
    REFUSED=1; continue
  fi
  kill "$pid" 2>/dev/null || true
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
if [ -n "$REFUSED" ]; then
  echo "role-stop: ports released ($ROLE_PORTS), but a pidfile above was not this role's process; see its line" >&2
  exit 1
fi
echo "role-stop: stopped${KEEP_BROKER:+ (broker kept running)}; ports released ($ROLE_PORTS)"

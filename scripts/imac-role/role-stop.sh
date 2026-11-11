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
# Its own PATH, not the caller's: a receiver or a shell that leaves out
# /usr/sbin (where macOS keeps lsof) would otherwise blind every port and
# ownership check. The same PATH as role-start and role-broker-drain.
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
# The role this copy is installed in: $ROLE/bin/role-stop.sh.
ROLE=$(cd "$(dirname "$0")/.." && pwd -P) || { echo "role-stop: FATAL: cannot resolve the role directory above $0" >&2; exit 1; }
export PATH="$ROLE/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
. "$ROLE/bin/role-ports.sh" || { echo "role-stop: FATAL: $ROLE/bin/role-ports.sh is missing or refused (above)" >&2; exit 1; }
if [ -z "${ROLE_APP_PORTS:-}" ] || [ -z "${ROLE_BROKER_PORTS:-}" ]; then
  echo "role-stop: FATAL: $ROLE/bin/role-ports.sh does not define ROLE_APP_PORTS and ROLE_BROKER_PORTS; install role-ports.sh from the same checkout as this script" >&2
  exit 1
fi
# When this root declares a listener subset in its private imac.env, stop only
# ever waits on or clears THAT subset's ports: the other root's listeners are
# expected to stay bound and are none of this stop's business. The value is
# read, never sourced. Absent (every pre-split install) the full tables above
# apply unchanged.
ROLE_LISTENERS=$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)*IMAC_ROLE_LISTENERS=//p' "$ROLE/config/imac.env" 2>/dev/null | tail -n 1 | tr -d "\"'")
if [ -n "$ROLE_LISTENERS" ]; then
  for stop_listener in $ROLE_LISTENERS; do
    case "$stop_listener" in
      testing|preview|static|executor|voice) ;;
      *) echo "role-stop: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names unknown listener '$stop_listener'" >&2; exit 1 ;;
    esac
  done
  # shellcheck disable=SC2086
  ROLE_APP_PORTS=$(ports_for_listeners $ROLE_LISTENERS)
  # shellcheck disable=SC2086
  ROLE_BROKER_PORTS=$(broker_ports_for_listeners $ROLE_LISTENERS)
fi
# --keep-broker stops every writer and leaves the message broker running, so a
# rollback can check it holds nothing undelivered (role-broker-drain.sh) with
# nothing left to add to it, and so an ordinary deploy whose broker is
# unchanged does not restart it. --keep-voice leaves the voice bridge running
# for the same reason: a deploy restarting it cut dictation off mid-speech.
# role-deploy.mjs passes each only when the service's fingerprint is unchanged.
KEEP_BROKER=""
KEEP_VOICE=""
for stop_arg in "$@"; do
  case "$stop_arg" in
    --keep-broker) KEEP_BROKER=1 ;;
    --keep-voice) KEEP_VOICE=1 ;;
    *) echo "role-stop: FATAL: unsupported argument $stop_arg" >&2; exit 1 ;;
  esac
done
VOICE_PORTS=$(ports_for_listeners voice)
ROLE_PORTS=""
for stop_port in $ROLE_APP_PORTS; do
  if [ -n "$KEEP_VOICE" ]; then
    case " $VOICE_PORTS " in *" $stop_port "*) continue ;; esac
  fi
  ROLE_PORTS="$ROLE_PORTS $stop_port"
done
[ -n "$KEEP_BROKER" ] || ROLE_PORTS="$ROLE_PORTS $ROLE_BROKER_PORTS"
ROLE_PORTS=${ROLE_PORTS# }
CHECKOUT_REAL=$(cd "$ROLE/checkout" 2>/dev/null && pwd -P || echo "$ROLE/checkout")
REFUSED=""
# Pids a pidfile names but that were refused below: never signalled by any
# later step, whatever port they hold.
REFUSED_PIDS=""
is_refused() {
  case " $REFUSED_PIDS " in *" $1 "*) return 0 ;; esac
  return 1
}

# in_role PID -> exit 0 when the process's working directory is inside the
# role or its checkout: every process role-start launches runs from there.
in_role() {
  ir_cwd=$(lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  case "$ir_cwd" in
    "$ROLE"|"$ROLE"/*|"$CHECKOUT_REAL"|"$CHECKOUT_REAL"/*) return 0 ;;
  esac
  return 1
}

# start_marker PID -> the process's start time as ps prints it (lstart),
# spaces collapsed: the same text role-start.sh stored in the pidfile.
start_marker() {
  ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//'
}

# A pidfile's process is stopped only when it is this role's: the pidfile's
# first line is a positive integer, the process is alive, it runs from the
# role, and its start time is the one role-start.sh recorded on the second
# line -- so a pid reused by any later process is never signalled. A pidfile
# without that line (written before role-start recorded it) is not trusted.
# Anything else is left alone and named, and the stop fails.
#
# Loops before children. A loop respawns its child whenever the child exits,
# so a child pidfile checked while its loop runs names a moving target: a
# crash-looping child (one that cannot bind its port, say) exits between the
# checks below and was refused as foreign, failing the stop and with it the
# deploy (2026-11-11, the tunnel loop). With the loop stopped first, the child
# pidfile names the last child, which either still runs or is gone.
#
# A process that exits during the checks is gone, not foreign: each refusal
# looks again first, so only a process still alive is ever refused.
gone() {
  kill -0 "$1" 2>/dev/null && return 1
  rm -f "$2"
  return 0
}
LOOP_PIDFILES=""
CHILD_PIDFILES=""
for pidfile in "$ROLE"/run/*.pid; do
  case "$pidfile" in
    *.child.pid) CHILD_PIDFILES="$CHILD_PIDFILES $pidfile" ;;
    *) LOOP_PIDFILES="$LOOP_PIDFILES $pidfile" ;;
  esac
done
stopped_loops=""
# Role paths contain no spaces (role-start builds them from $HOME/apps/tlda).
for pidfile in $LOOP_PIDFILES -- $CHILD_PIDFILES; do
  if [ "$pidfile" = "--" ]; then
    # Let the stopped loops exit before their children's pidfiles are read.
    [ -n "$stopped_loops" ] && sleep 1
    continue
  fi
  [ -e "$pidfile" ] || continue
  case "$KEEP_BROKER:$pidfile" in 1:*/run/broker.pid|1:*/run/broker.child.pid|1:*/run/preview-broker.pid|1:*/run/preview-broker.child.pid) continue ;; esac
  case "$KEEP_VOICE:$pidfile" in 1:*/run/voice.pid|1:*/run/voice.child.pid) continue ;; esac
  pid=$(head -n 1 "$pidfile" | head -c 32 | tr -d ' ')
  stored=$(sed -n 2p "$pidfile" | tr -s ' ' | sed 's/^ //; s/ $//')
  case "$pid" in
    ""|0*|*[!0-9]*)
      echo "role-stop: $pidfile holds '$pid', not a process id; nothing was signalled for it" >&2
      REFUSED=1; continue ;;
  esac
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$pidfile"
    continue
  fi
  if [ -z "$stored" ]; then
    gone "$pid" "$pidfile" && continue
    echo "role-stop: $pidfile names pid $pid but records no start time, so it cannot be told from a reused pid; it was left running and the pidfile kept" >&2
    REFUSED=1; REFUSED_PIDS="$REFUSED_PIDS $pid"; continue
  fi
  if ! in_role "$pid"; then
    gone "$pid" "$pidfile" && continue
    echo "role-stop: $pidfile names pid $pid, which is not running from this role ($ROLE or $CHECKOUT_REAL); it was left running and the pidfile kept" >&2
    REFUSED=1; REFUSED_PIDS="$REFUSED_PIDS $pid"; continue
  fi
  live=$(start_marker "$pid")
  if [ "$live" != "$stored" ]; then
    gone "$pid" "$pidfile" && continue
    echo "role-stop: $pidfile names pid $pid, which started at '$live', not at the recorded '$stored': a reused pid; it was left running and the pidfile kept" >&2
    REFUSED=1; REFUSED_PIDS="$REFUSED_PIDS $pid"; continue
  fi
  kill "$pid" 2>/dev/null || true
  rm -f "$pidfile"
  case "$pidfile" in *.child.pid) ;; *) stopped_loops=1 ;; esac
done
sleep 1

# role_listeners PORT... -> the PIDs listening on these ports that this role
# started: their working directory is inside the role or its checkout.
role_listeners() {
  for rs_port in "$@"; do
    for rs_pid in $(lsof -nP -t -iTCP:"$rs_port" -sTCP:LISTEN 2>/dev/null || true); do
      is_refused "$rs_pid" && continue
      rs_cwd=$(lsof -a -p "$rs_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
      case "$rs_cwd" in
        "$ROLE"|"$ROLE"/*|"$CHECKOUT_REAL"|"$CHECKOUT_REAL"/*) echo "$rs_pid" ;;
      esac
    done
  done
}

# An orphan of this role (no pidfile names it) still holding a role port.
# A port a refused pid holds is not waited on: that process stays.
WAIT_PORTS=""
for port in $ROLE_PORTS; do
  held_by_refused=""
  for holder in $(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true); do
    is_refused "$holder" && held_by_refused=1
  done
  [ -n "$held_by_refused" ] || WAIT_PORTS="$WAIT_PORTS $port"
done
# shellcheck disable=SC2086
for pid in $(role_listeners $WAIT_PORTS); do kill "$pid" 2>/dev/null || true; done
# shellcheck disable=SC2086
if ! wait_for_ports_free 10 $WAIT_PORTS; then
  echo "role-stop: TERM did not release every port; SIGKILLing this role's holders" >&2
  # shellcheck disable=SC2086
  for pid in $(role_listeners $WAIT_PORTS); do kill -9 "$pid" 2>/dev/null || true; done
  # shellcheck disable=SC2086
  if ! wait_for_ports_free 10 $WAIT_PORTS; then
    echo "role-stop: a port of this role ($ROLE) is held by a process it did not start (working directory outside $ROLE and $CHECKOUT_REAL); it was left running" >&2
    exit 1
  fi
fi
if [ -n "$REFUSED" ]; then
  echo "role-stop: released${WAIT_PORTS:+ ports$WAIT_PORTS}; left running, as refused above:${REFUSED_PIDS:- (no process; a pidfile held no pid)}" >&2
  exit 1
fi
echo "role-stop: stopped${KEEP_BROKER:+ (broker kept running)}${KEEP_VOICE:+ (voice kept running)}; ports released ($ROLE_PORTS)"

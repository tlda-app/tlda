#!/bin/sh
# role-ports.sh — port predicates shared by the iMac role lifecycle scripts.
# Sourced by role-start.sh, role-stop.sh, and the per-role respawn loops; it
# must stay dependency-free (POSIX sh + lsof + date) because the loops run it
# on every child exit.
#
# Why this file exists: on 2026-10-01 a testing deploy killed the role loop's
# background subshell instead of the node listener (child.pid tracked the
# subshell), orphaning the old server on port 5176 while the loop respawned
# children that crash-looped EADDRINUSE every 2s until the orphan was killed
# by hand. Every path that brings a listener up or down now orders itself on
# the port, not on pidfiles: stop waits for release, start refuses an
# occupied port, and a respawning loop waits for its port before rebooting.

# The role's ports, read by its lifecycle scripts from the copy installed in the
# role: the broker's two listeners, and the app's (5181 is the copy receiver
# inside testing).
ROLE_BROKER_PORTS="4222 4223 4224 4225"
ROLE_APP_PORTS="5176 5179 5180 5181 7711 8180"

# The ports one declared listener set binds, so a root that owns a subset of
# the listeners only ever waits on or clears its own ports. 5181 is the
# preview-copy receiver, served from inside the testing process.
ports_for_listeners() {
  pf_out=""
  for pf_name in "$@"; do
    case "$pf_name" in
      testing) pf_out="$pf_out 5176 5181" ;;
      preview) pf_out="$pf_out 5179" ;;
      static) pf_out="$pf_out 5180" ;;
      executor) pf_out="$pf_out 7711" ;;
      voice) pf_out="$pf_out 8180" ;;
    esac
  done
  echo $pf_out
}
broker_ports_for_listeners() {
  pf_out=""
  for pf_name in "$@"; do
    case "$pf_name" in
      testing) pf_out="$pf_out 4222 4223" ;;
      preview) pf_out="$pf_out 4224 4225" ;;
    esac
  done
  echo $pf_out
}

# Every check below asks lsof. Without it each one silently answers "nothing
# listens": a port held by the old role reads free, and a listener that came up
# never reads bound. Refuse instead, naming the PATH that was searched.
if ! command -v lsof >/dev/null 2>&1; then
  echo "role-ports.sh: FATAL: lsof is not on PATH ($PATH), so no port check can see a listener; macOS keeps it in /usr/sbin" >&2
  return 1 2>/dev/null || exit 1
fi

# port_is_bound PORT -> exit 0 when something listens on 127.0.0.1:PORT.
port_is_bound() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

# require_ports_free PORT... -> exit 0 when every port is free, else 1 naming
# the holder. Fail-closed: a caller that proceeds onto an occupied port builds
# the EADDRINUSE crash loop, so callers exit on failure.
require_ports_free() {
  rp_p=""
  for rp_p in "$@"; do
    if port_is_bound "$rp_p"; then
      echo "role: FATAL: port $rp_p is already bound:" >&2
      lsof -nP -iTCP:"$rp_p" -sTCP:LISTEN >&2 || true
      return 1
    fi
  done
  return 0
}

# wait_for_ports_free SECONDS PORT... -> exit 0 once every port is free, else
# 1 naming the holder. Used after TERM so the old listener is down and the
# port released before anything boots onto it.
wait_for_ports_free() {
  rp_deadline_s="$1"
  shift
  rp_end=$(( $(date +%s) + rp_deadline_s ))
  for rp_p in "$@"; do
    while port_is_bound "$rp_p"; do
      if [ "$(date +%s)" -ge "$rp_end" ]; then
        echo "role: port $rp_p still bound after ${rp_deadline_s}s:" >&2
        lsof -nP -iTCP:"$rp_p" -sTCP:LISTEN >&2 || true
        return 1
      fi
      sleep 1
    done
  done
  return 0
}

# wait_for_ports_bound SECONDS PORT... -> exit 0 once every port has a
# listener, else 1 naming the ports still free. Used to start a dependent
# process onto a listener that is already up.
wait_for_ports_bound() {
  rp_deadline_s="$1"
  shift
  rp_end=$(( $(date +%s) + rp_deadline_s ))
  for rp_p in "$@"; do
    while ! port_is_bound "$rp_p"; do
      if [ "$(date +%s)" -ge "$rp_end" ]; then
        echo "role: nothing listens on port $rp_p after ${rp_deadline_s}s" >&2
        return 1
      fi
      sleep 1
    done
  done
  return 0
}

# kill_port_holders PORT... — SIGKILL whatever listens on each port. Last
# resort after TERM plus a wait; callers re-wait afterwards and fail loud if
# the port is still held.
kill_port_holders() {
  for rp_p in "$@"; do
    rp_holders=$(lsof -nP -t -iTCP:"$rp_p" -sTCP:LISTEN 2>/dev/null || true)
    for rp_pid in $rp_holders; do
      kill -9 "$rp_pid" 2>/dev/null || true
    done
  done
}

#!/bin/sh
# role-start.sh — boot the iMac role (broker + testing + preview + static + receiver + executor + preview-integration + voice + hosted MCP tunnel).
# checkout is the config authority: committed imac-*.yaml are installed over the
# migrated data dir at every boot, the way fly-entrypoint-live.sh does it.
# Supervision is one restart loop per process (nohup + pidfiles); there is no
# tmux or launchd on this box by design (see ~/work/dot-claude/reference/imac-machine-role.md).
#
# Versioned at scripts/imac-role/role-start.sh; installed to ~/apps/tlda/bin/
# by copying. Edit in the repo and reinstall, never fork on the box.
set -u

# Installed copies live in a role root's bin/ and run THAT root, the way
# role-stop.sh already resolves itself: two roots (testing, Preview) share this
# one script without either hardcoding the other's home. Run from the repo
# (tests, development) it keeps the historical testing root.
case "$0" in
  */bin/role-start.sh) ROLE=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd -P) || { echo "role-start: cannot resolve role root from $0" >&2; exit 1; } ;;
  *) ROLE="$HOME/apps/tlda" ;;
esac
CHECKOUT="$ROLE/checkout"
DATA="$ROLE/data"
# --keep-broker and --keep-voice leave a running broker or voice bridge in
# place: role-deploy.mjs passes them when the candidate's fingerprint for that
# service (role-service-fingerprint.mjs) equals the running one's, so an
# ordinary app deploy no longer cuts off dictation or the broker.
KEEP_BROKER=""
KEEP_VOICE=""
for start_arg in "$@"; do
  case "$start_arg" in
    --keep-broker) KEEP_BROKER=--keep-broker ;;
    --keep-voice) KEEP_VOICE=--keep-voice ;;
    *) echo "role-start: unsupported argument $start_arg" >&2; exit 1 ;;
  esac
done

if [ ! -f "$ROLE/config/imac.env" ]; then
  echo "role-start: $ROLE/config/imac.env is missing" >&2
  exit 1
fi
# The broker password is never taken from the environment this script was
# started in, nor from imac.env: it is read from its own file below and handed
# to each broker's config and its owning server alone.
unset TLDA_BROKER_PASSWORD
# shellcheck disable=SC1091
set -a
. "$ROLE/config/imac.env"
set +a
if [ -n "${TLDA_BROKER_PASSWORD+set}" ]; then
  echo "role-start: FATAL: $ROLE/config/imac.env sets TLDA_BROKER_PASSWORD, which would reach every role process; it belongs in $ROLE/config/secrets/TLDA_BROKER_PASSWORD (mode 600) instead. Move it there and remove it from imac.env." >&2
  exit 1
fi
# /usr/sbin and /sbin: macOS keeps lsof there, and every port check reads it
# (role-ports.sh). The same PATH in role-start, role-stop and role-broker-drain.
export PATH="$ROLE/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Deployment values come from the private $ROLE/config/imac.env, never from this
# file: the script is installed from the candidate checkout at every deploy, so
# a value edited into the installed copy is overwritten, and a value committed
# here is public. Each is passed to the processes that need it and to no other.
# A value that is required and absent, or that is not a plain word or path, stops
# the boot with the name, rather than starting a role that quietly differs.
#
#   IMAC_QUARTO_R                         the rendering processes (required when this root owns testing or the executor)
#   IMAC_EXECUTOR_BUILD_UTILITY_SMALL     executor only: 1 to run small builds at utility priority
#   IMAC_TESTING_PREVIEW_INTEGRATION      testing only: 1 to assemble the preview course from members
#   IMAC_PREVIEW_COURSE_PROJECT           the project that integration assembles (default index)
#   IMAC_ROLE_LISTENERS                   which listeners this root owns (below)
#
# Which listeners this root owns is read FIRST, because what else is
# required depends on it: a root is never made to provision inputs for
# listeners it does not run. (Full account where the set is used, below.)
ROLE_LISTENERS=$(sed -n 's/^[[:space:]]*\(export[[:space:]]*\)*IMAC_ROLE_LISTENERS=//p' "$ROLE/config/imac.env" | tail -n 1 | tr -d "\"'")
[ -n "$ROLE_LISTENERS" ] || ROLE_LISTENERS="testing preview static executor voice"
seen_listeners=""
for listener_name in $ROLE_LISTENERS; do
  case "$listener_name" in
    testing|preview|static|executor|voice) ;;
    *) echo "role-start: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names unknown listener '$listener_name' (known: testing preview static executor voice)" >&2; exit 1 ;;
  esac
  case " $seen_listeners " in *" $listener_name "*) echo "role-start: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names '$listener_name' twice" >&2; exit 1 ;; esac
  seen_listeners="$seen_listeners $listener_name"
done
[ -n "$seen_listeners" ] || { echo "role-start: FATAL: IMAC_ROLE_LISTENERS in $ROLE/config/imac.env names no listeners" >&2; exit 1; }
owns_listener() { case " $ROLE_LISTENERS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

for name in IMAC_QUARTO_R IMAC_EXECUTOR_BUILD_UTILITY_SMALL IMAC_TESTING_PREVIEW_INTEGRATION IMAC_PREVIEW_COURSE_PROJECT; do
  eval "value=\${$name:-}"
  case "$value" in
    *[!A-Za-z0-9_./-]*) echo "role-start: FATAL: $name in $ROLE/config/imac.env must be a plain word or path" >&2; exit 1 ;;
  esac
done
# R renders documents — the testing server (in-process history renders) and
# the build executor. A root owning neither (the Preview root) boots without
# one; the receiver judges the same way before it stops anything.
if { owns_listener testing || owns_listener executor; } && { [ -z "${IMAC_QUARTO_R:-}" ] || [ ! -x "$IMAC_QUARTO_R" ]; }; then
  echo "role-start: FATAL: IMAC_QUARTO_R in $ROLE/config/imac.env must name the R that carries the course packages (got '${IMAC_QUARTO_R:-}')" >&2
  exit 1
fi
for name in IMAC_EXECUTOR_BUILD_UTILITY_SMALL IMAC_TESTING_PREVIEW_INTEGRATION; do
  eval "value=\${$name:-}"
  case "$value" in
    ""|1) ;;
    *) echo "role-start: FATAL: $name in $ROLE/config/imac.env must be 1 or unset (got '$value')" >&2; exit 1 ;;
  esac
done
PREVIEW_COURSE_PROJECT="${IMAC_PREVIEW_COURSE_PROJECT:-index}"

# The listener set (read above, before the values it gates): the receiver
# reads the same declaration, so what starts here is what a deploy
# verifies, and the other root's listeners are never started, waited on or
# cleared from here. It is read as text, not from the sourced value: an
# unquoted multi-word value does not survive sourcing, and the receiver
# and role-stop read the same line as text — all three judge it alike.

# Nothing inherited from whatever launched this script, and nothing imac.env
# exports under these names, may reach a process. Each is given below, inline, to
# the one process that owns it; the IMAC_* settings above are the only way to turn
# one on. A stale export of TLDA_PREVIEW_INTEGRATION would otherwise reach the
# preview process and the executor.
# Each process selects its environment from its own daemon declaration. The
# config-apply caller's --env must not select the environment of every loop.
for name in TLDA_ENV PORT TLDA_CONFIG_DIR TLDA_FLEET_DB PROJECTS_DIR TLDA_STATIC_DIR TLDA_LIVE_STORE_URL \
    TLDA_CLASSROOM_DB TLDA_CLASSROOM_FILES_DIR TLDA_CLASSROOM_ROOMS_DIR TLDA_CLASSROOM_CLIENT_LOG TLDA_CLASSROOM_READER_URLS TLDA_CLASSROOM_PUBLICATION_MANIFEST \
    TLDA_PREVIEW_COPY_RECEIVE TLDA_PREVIEW_COPY_PORT TLDA_PREVIEW_COPY_HOST TLDA_PREVIEW_PROJECT \
    TLDA_PREVIEW_INTEGRATION TLDA_PREVIEW_ARTIFACT_STORE TLDA_PREVIEW_COURSE_PROJECT \
    TLDA_PREVIEW_DESTINATION TLDA_PREVIEW_HOST TLDA_PREVIEW_STATE \
    TLDA_BUILD_EXECUTOR_ROOT TLDA_BUILD_EXECUTOR_PORT TLDA_BUILD_EXECUTOR_HOST TLDA_BUILD_EXECUTOR_PROJECTS_DIR TLDA_BUILD_UTILITY_SMALL; do
  unset "$name"
done

# WHICH R RENDERS A DOCUMENT IS A PROPERTY OF THIS BOX, NOT OF ONE PROCESS.
# This machine has two R installations and only one of them carries the course's
# packages: /usr/local/bin/R is R 4.1 with `gt` (and the rest); the Homebrew R
# 4.3.3 that PATH above reaches first has none of them. Quarto's knitr engine
# picks its R from QUARTO_R, so anything that renders a .qmd without this set
# dies on the first `library()` in shared/shared-code.qmd.
#
# It was on the executor's launch line alone, which made it true of builds and
# false of everything else. The compare/history view renders old versions of a
# document IN THE SERVER PROCESS (server/lib/historical-quarto.mjs), so every
# version of every course chapter and deck was unrenderable there while live
# builds passed: scrubbing back gave an empty second column and no reason.
# Exported for the whole role so each loop renders with the same R. A root
# with no rendering listener has no R to export.
case "${IMAC_QUARTO_R:-}" in ?*) export QUARTO_R="$IMAC_QUARTO_R" ;; esac
export NODE_ENV=production
export HOST=127.0.0.1
export TLDA_PROMOTION_SOURCE_URL="https://pic-preview.cormorant-matrix.ts.net"
export TLDA_COURSE_PUBLICATION_GENERATORS='{"qtm285-book":{"repository":"https://github.com/qtm285/qtm285.github.io.git","revision":"12875b508729cb96be2628b84be709b24b100008"}}'

. "$ROLE/bin/role-ports.sh" || { echo "role-start: FATAL: $ROLE/bin/role-ports.sh is missing or refused (above)" >&2; exit 1; }

for d in tlda-config preview-store/config preview-store/projects preview-store/uploads \
    uploads static-site executor-cache fleet-task-doc broker; do
  mkdir -p "$DATA/$d"
done
mkdir -p "$ROLE/run"

OWNED_DEPLOYMENTS=""
owns_listener testing && OWNED_DEPLOYMENTS="$OWNED_DEPLOYMENTS imac-testing:$DATA/tlda-config"
owns_listener preview && OWNED_DEPLOYMENTS="$OWNED_DEPLOYMENTS imac-preview:$DATA/preview-store/config"
for f in server.yaml daemon.yaml; do
  for dep in $OWNED_DEPLOYMENTS; do
    src="$ROLE/config/deployments/${dep%%:*}/$f"
    if [ ! -f "$src" ]; then
      echo "role-start: FATAL: $src is missing" >&2
      exit 1
    fi
    cp "$src" "${dep##*:}/$f"
  done
done
echo "role-start: installed deployment configs for this root's listeners ($ROLE_LISTENERS)"

cd "$CHECKOUT" || exit 1
if owns_listener testing; then
  node scripts/install-private-environment-url.mjs \
    "$DATA/tlda-config/daemon.yaml" "$DATA/tlda-config/server.yaml" || exit 1
fi

# Preview owns a separate database and must not compete for testing's streams.
# Its broker is enabled by the existing private preview server declaration.
# A root that does not own preview never reads that declaration.
if owns_listener preview; then
PREVIEW_MODE=$(TLDA_CONFIG_DIR="$DATA/preview-store/config" node --input-type=module <<'NODE'
import { loadServerConfig } from './shared/config.mjs'
let broker
try {
  const config = loadServerConfig()
  if (config.serverEntry === 'classroom') { console.log('classroom'); process.exit(0) }
  broker = config.broker
}
catch { console.error('role-start: preview server configuration could not be read and validated'); process.exit(1) }
if (broker && (broker.url !== 'nats://127.0.0.1:4224' || broker.clientWebsocketUrl !== 'ws://127.0.0.1:4225'
  || broker.user !== 'tlda-server' || broker.passwordEnv !== 'TLDA_BROKER_PASSWORD')) {
  console.error('preview broker must use the role-owned loopback ports 4224/4225 and the existing server credential file'); process.exit(1)
}
console.log(broker ? '1' : '0')
NODE
) || exit 1
case "$PREVIEW_MODE" in
  0|1) PREVIEW_BROKER="$PREVIEW_MODE" ;;
  classroom) PREVIEW_BROKER=0 ;;
  *) echo "role-start: FATAL: could not determine preview entry and broker declaration" >&2; exit 1 ;;
esac
else
  PREVIEW_MODE=off
  PREVIEW_BROKER=0
fi

for pidfile in "$ROLE"/run/*.pid; do
  [ -e "$pidfile" ] || continue
  if kill -0 "$(head -n 1 "$pidfile")" 2>/dev/null; then
    case "$KEEP_BROKER:$pidfile" in
      --keep-broker:*/run/broker.pid|--keep-broker:*/run/broker.child.pid|--keep-broker:*/run/preview-broker.pid|--keep-broker:*/run/preview-broker.child.pid)
        pid=$(head -n 1 "$pidfile")
        stored=$(sed -n 2p "$pidfile" | tr -s ' ' | sed 's/^ //; s/ $//')
        live=$(ps -o lstart= -p "$pid" | tr -s ' ' | sed 's/^ //; s/ $//')
        broker_name=${pidfile##*/}; broker_name=${broker_name%%.*}
        command=$(ps -o command= -p "$pid")
        case "$command" in *"$DATA/$broker_name/nats-server.conf"*) ;; *) echo "role-start: FATAL: $pidfile does not name its broker configuration" >&2; exit 1 ;; esac
        if [ -z "$stored" ] || [ "$stored" != "$live" ]; then echo "role-start: FATAL: $pidfile start identity changed" >&2; exit 1; fi
        continue ;;
    esac
    # A kept voice bridge is held the same way: its own pidfiles, still the
    # process they were written for. retain_service below checks it listens.
    case "$KEEP_VOICE:$pidfile" in
      --keep-voice:*/run/voice.pid|--keep-voice:*/run/voice.child.pid)
        pid=$(head -n 1 "$pidfile")
        stored=$(sed -n 2p "$pidfile" | tr -s ' ' | sed 's/^ //; s/ $//')
        live=$(ps -o lstart= -p "$pid" | tr -s ' ' | sed 's/^ //; s/ $//')
        if [ -z "$stored" ] || [ "$stored" != "$live" ]; then echo "role-start: FATAL: $pidfile start identity changed" >&2; exit 1; fi
        continue ;;
    esac
    echo "role-start: $pidfile is live; run role-stop.sh first" >&2
    exit 1
  fi
  rm -f "$pidfile"
done

# Pidfiles alone cannot see an orphaned listener, and a second server booted
# onto an occupied port crash-loops EADDRINUSE: refuse to boot at all unless
# every role port is free (5181 is the copy receiver inside testing).
# shellcheck disable=SC2086
# Only this root's own ports gate its boot; the other root's listeners are
# expected to be bound and are none of this start's business.
START_APP_PORTS=$(ports_for_listeners $ROLE_LISTENERS)
START_BROKER_PORTS=$(broker_ports_for_listeners $ROLE_LISTENERS)
[ "$KEEP_BROKER" = --keep-broker ] && START_BROKER_PORTS=""
# A kept voice bridge still holds its port; only the listeners being started need theirs free.
[ "$KEEP_VOICE" = --keep-voice ] && START_APP_PORTS=$(ports_for_listeners $(printf '%s\n' $ROLE_LISTENERS | grep -vx voice))
# shellcheck disable=SC2086
require_ports_free $START_BROKER_PORTS $START_APP_PORTS || exit 1

launch() {
  name="$1"; child="$2"; cmd="$3"; port="$4"
  # child.pid is the LISTENER's pid: every $cmd below execs node, so the
  # background job replaces itself with the server and killing the pidfile
  # kills the listener instead of orphaning it on its port. Each pidfile
  # holds the pid and, on its second line, the process's start time
  # (ps lstart): role-stop.sh signals a pid only while that still matches, so
  # a pid reused by another process is never signalled.
  # The loop re-sources role-ports.sh because it runs in a fresh shell; if
  # the lib ever goes missing mid-run, respawns continue without the port
  # wait and say so, rather than wedging the role silent.
  # Archive only with no child holding the descriptor; keep every generation.
  # Report archive failure but preserve service availability and existing bytes.
  nohup sh -c ". \"$ROLE/bin/role-ports.sh\" 2>/dev/null || wait_for_ports_free() { echo \"[role] $name: role-ports.sh missing; respawning without port wait\" >>\"$ROLE/log/$name.log\"; return 0; }; while true; do node '$CHECKOUT/bin/rotate-role-log.mjs' '$ROLE/log/$name.log' 2>>\"$ROLE/log/$name.log\" || echo \"[role] $name: log archive failed; starting child with existing log\" >>\"$ROLE/log/$name.log\"; $cmd >>\"$ROLE/log/$name.log\" 2>&1 & cp=\$!; { echo \$cp; ps -o lstart= -p \$cp; } >\"$ROLE/run/$name.child.pid\"; wait \$cp; echo \"[role] $name exited with status \$?; waiting for port $port\" >>\"$ROLE/log/$name.log\"; wait_for_ports_free 30 $port >>\"$ROLE/log/$name.log\" 2>&1 || echo \"[role] $name: port $port still held after 30s; respawning anyway\" >>\"$ROLE/log/$name.log\"; sleep 2; done" \
    >/dev/null 2>&1 &
  lp=$!
  { echo "$lp"; ps -o lstart= -p "$lp"; } >"$ROLE/run/$name.pid"
  echo "role-start: $name launched ($child)"
}

# Record what a long-lived service runs, so the next deploy can tell whether it
# may keep running (role-service-fingerprint.mjs). A failure costs only the
# next deploy's chance to keep it: an absent fingerprint never matches.
record_fingerprint() {
  node "$CHECKOUT/scripts/imac-role/role-service-fingerprint.mjs" "$CHECKOUT" "$1" --role "$ROLE" >"$ROLE/run/$1.fingerprint.tmp" 2>>"$ROLE/log/$1.log" \
    && mv "$ROLE/run/$1.fingerprint.tmp" "$ROLE/run/$1.fingerprint" \
    || { rm -f "$ROLE/run/$1.fingerprint.tmp" "$ROLE/run/$1.fingerprint"; echo "role-start: could not record $1's fingerprint; the next deploy restarts it" >&2; }
}

# A kept service must still be running, with both its pidfiles live and its
# ports bound; anything less fails the start rather than leaving it absent.
retain_service() {
  rs_name="$1"; shift
  for suffix in pid child.pid; do
    pidfile="$ROLE/run/$rs_name.$suffix"
    if [ ! -f "$pidfile" ] || ! kill -0 "$(head -n 1 "$pidfile")" 2>/dev/null; then
      echo "role-start: FATAL: cannot retain $rs_name: $pidfile is missing or names no running process" >&2; return 1
    fi
  done
  [ "$#" -eq 0 ] || wait_for_ports_bound 10 "$@" || { echo "role-start: FATAL: retained $rs_name is not listening on $*" >&2; return 1; }
  echo "role-start: $rs_name kept running (unchanged since it was launched)"
}

# The message broker the testing server notifies agents and hears daemons
# through (docs/messaging-broker.md). Both listeners are loopback; clients
# reach it through testing's /nats route on the existing origin. Its config is
# the checkout's example with this role's ports, store and server password
# filled in, rendered at every boot so it always matches the code. It holds
# the password, so it is written mode 600 under data/.
#
# A checkout without the example predates the broker (a rollback to older
# code), and runs no broker.
BROKER_TEMPLATE="$CHECKOUT/config/examples/nats-server.conf"
# This root runs a broker only for a server it owns that declares one: the
# testing broker with the testing listener, the preview broker when the
# preview declaration enables it. A root owning neither needs no nats-server,
# no password file and no broker ports.
WANT_BROKER=0
owns_listener testing && WANT_BROKER=1
[ "$PREVIEW_BROKER" = 1 ] && WANT_BROKER=1
if [ "$WANT_BROKER" = 0 ]; then
  BROKER_STATE="no broker (this root owns no broker listener)"
elif [ -f "$BROKER_TEMPLATE" ]; then
  NATS_SERVER=$(command -v nats-server) || { echo "role-start: FATAL: this checkout needs the message broker and nats-server is not on PATH ($PATH)" >&2; exit 1; }
  BROKER_PASSWORD_FILE="$ROLE/config/secrets/TLDA_BROKER_PASSWORD"
  if [ ! -f "$BROKER_PASSWORD_FILE" ] || [ -L "$BROKER_PASSWORD_FILE" ]; then
    echo "role-start: FATAL: this checkout needs the message broker's password in $BROKER_PASSWORD_FILE (a regular file, mode 600)" >&2
    exit 1
  fi
  broker_password=$(cat "$BROKER_PASSWORD_FILE")
  case "$broker_password" in
    "") echo "role-start: FATAL: $BROKER_PASSWORD_FILE is empty" >&2; exit 1 ;;
    *[!A-Za-z0-9_-]*) echo "role-start: FATAL: $BROKER_PASSWORD_FILE has characters other than letters, digits, - and _" >&2; exit 1 ;;
  esac
  start_broker() {
  broker_name="$1"; broker_port="$2"; broker_ws_port="$3"
  if [ "$KEEP_BROKER" = --keep-broker ]; then
    retain_service "$broker_name" "$broker_port" "$broker_ws_port" || return 1
    return 0
  fi
  mkdir -p "$DATA/$broker_name"
  BROKER_CONF="$DATA/$broker_name/nats-server.conf"
  # awk reads the password from its own environment, so it is on no command
  # line and is not exported to anything else.
  (
    umask 077
    TLDA_BROKER_PASSWORD="$broker_password" BROKER_STORE="$DATA/$broker_name/jetstream" BROKER_PORT="$broker_port" BROKER_WEBSOCKET_PORT="$broker_ws_port" awk '{
      gsub(/@PORT@/, ENVIRON["BROKER_PORT"]); gsub(/@WEBSOCKET_PORT@/, ENVIRON["BROKER_WEBSOCKET_PORT"])
      gsub(/@STORE_DIR@/, ENVIRON["BROKER_STORE"]); gsub(/@SERVER_PASSWORD@/, ENVIRON["TLDA_BROKER_PASSWORD"])
      print
    }' "$BROKER_TEMPLATE" >"$BROKER_CONF.tmp"
  ) || { echo "role-start: FATAL: could not render $BROKER_CONF from $BROKER_TEMPLATE" >&2; exit 1; }
  chmod 600 "$BROKER_CONF.tmp" && mv "$BROKER_CONF.tmp" "$BROKER_CONF" || exit 1
  if grep -q '@[A-Z_]*@' "$BROKER_CONF"; then
    echo "role-start: FATAL: $BROKER_CONF still has placeholders: $(grep -o '@[A-Z_]*@' "$BROKER_CONF" | sort -u | tr '\n' ' ')" >&2
    exit 1
  fi
  launch "$broker_name" "nats-server (loopback :$broker_port, websocket :$broker_ws_port)" \
    "exec '$NATS_SERVER' -c '$BROKER_CONF'" \
    "$broker_port"
  [ "$broker_name" = broker ] && record_fingerprint broker
  # The testing server waits for the broker on its own, but starting it onto a
  # listening broker keeps its log free of a first-connect failure.
  if ! wait_for_ports_bound 10 "$broker_port" "$broker_ws_port"; then
    echo "role-start: $broker_name is not listening on $broker_port/$broker_ws_port after 10s; the last lines of $ROLE/log/$broker_name.log:" >&2
    tail -5 "$ROLE/log/$broker_name.log" >&2 2>/dev/null || echo "  (no broker log yet)" >&2
    return 1
  fi
  }
  if owns_listener testing; then start_broker broker 4222 4223 || exit 1; fi
  if [ "$PREVIEW_BROKER" = 1 ]; then start_broker preview-broker 4224 4225 || exit 1; fi
  unset broker_password
  BROKER_STATE="broker running"
else
  if [ "$PREVIEW_BROKER" = 1 ]; then echo "role-start: FATAL: preview declares a broker but this checkout has no broker template" >&2; exit 1; fi
  BROKER_STATE="no broker (this checkout has no $BROKER_TEMPLATE)"
fi
# Which trigger refreshes the preview copy after a build is decided by the one
# flag (server/lib/build-dispatch.mjs): with integration on, any member build
# re-stitches the course and the whole-book trigger is never consulted; without
# it, only a build of TLDA_PREVIEW_PROJECT does. So the two are exclusive here.
# Testing alone gets them: the preview process and the executor never refresh.
if [ "${IMAC_TESTING_PREVIEW_INTEGRATION:-}" = 1 ]; then
  TESTING_PREVIEW="TLDA_PREVIEW_INTEGRATION=1 TLDA_PREVIEW_ARTIFACT_STORE='$DATA/executor-cache' TLDA_PREVIEW_COURSE_PROJECT=$PREVIEW_COURSE_PROJECT"
else
  TESTING_PREVIEW="TLDA_PREVIEW_PROJECT=qtm285-book"
fi
EXECUTOR_UTILITY=""
[ "${IMAC_EXECUTOR_BUILD_UTILITY_SMALL:-}" = 1 ] && EXECUTOR_UTILITY="TLDA_BUILD_UTILITY_SMALL=1"

# No launch token reaches a role process from the environment this script was
# started in, or from imac.env; the testing loop alone re-exports one, below.
for name in $(env | sed -n 's/^\(TLDA_LAUNCH_TOKEN[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$name"
done

# Credentials the testing server alone holds (a cloud machine's launch-routine
# fire token, written by the role config apply; the message broker's password):
# one mode-600 file per variable under $ROLE/config/secrets. Each is exported
# inside the testing loop, so a value never appears on a command line and never
# reaches another process, least of all the build executor, which runs document
# code. The server takes the broker password out of its own environment as it
# starts, so what it spawns does not inherit it either (server/lib/broker-password.mjs).
TESTING_SECRETS="for f in '$ROLE/config/secrets'/TLDA_LAUNCH_TOKEN* '$ROLE/config/secrets/TLDA_BROKER_PASSWORD'; do [ -f \"\$f\" ] && [ ! -L \"\$f\" ] || continue; case \"\${f##*/}\" in *[!A-Z0-9_]*) continue ;; TLDA_LAUNCH_TOKEN|TLDA_LAUNCH_TOKEN_?*|TLDA_BROKER_PASSWORD) export \"\${f##*/}=\$(cat \"\$f\")\" ;; esac; done;"

PREVIEW_SECRETS=""
if [ "$PREVIEW_BROKER" = 1 ]; then
  PREVIEW_SECRETS="export TLDA_BROKER_PASSWORD=\$(cat '$ROLE/config/secrets/TLDA_BROKER_PASSWORD');"
fi

if owns_listener testing; then
launch testing "unified-server.mjs --i-am-tlda-cli (testing)" \
  "$TESTING_SECRETS cd '$CHECKOUT/server' && PORT=5176 TLDA_CONFIG_DIR='$DATA/tlda-config' TLDA_FLEET_DB='$DATA/tlda-config/fleet.db' PROJECTS_DIR='$DATA/projects' TLDA_PREVIEW_COPY_RECEIVE=1 TLDA_PREVIEW_COPY_PORT=5181 TLDA_PREVIEW_COPY_HOST=127.0.0.1 TLDA_STATIC_DIR='$DATA/static-site' $TESTING_PREVIEW TLDA_PREVIEW_DESTINATION='$ROLE/config/deployments/imac-preview' TLDA_PREVIEW_HOST=http://127.0.0.1:5181 exec node --import tsx unified-server.mjs --i-am-tlda-cli" \
  5176
fi
if owns_listener preview && [ "$PREVIEW_MODE" = classroom ]; then
  # The existing preview loop is the sole writer of these existing room files.
  # Command substitution assigns validated reader JSON as data, never as shell.
  launch preview "classroom-server.mjs --i-am-tlda-cli (preview)" \
    "cd '$CHECKOUT' && TLDA_CLASSROOM_READER_URLS=\$(TLDA_CONFIG_DIR='$DATA/preview-store/config' node --input-type=module -e 'import { loadServerConfig } from \"./shared/config.mjs\"; console.log(JSON.stringify(loadServerConfig().classroomReaderUrls || []))') && TLDA_CLASSROOM_PUBLICATION_MANIFEST=\$(TLDA_CONFIG_DIR='$DATA/preview-store/config' node --input-type=module -e 'import { loadServerConfig } from \"./shared/config.mjs\"; process.stdout.write(loadServerConfig().classroomPublicationManifest || \"\")') && export TLDA_CLASSROOM_READER_URLS TLDA_CLASSROOM_PUBLICATION_MANIFEST && PORT=5179 TLDA_CLASSROOM_DB='$DATA/preview-store/config/classroom.db' TLDA_CLASSROOM_FILES_DIR='$DATA/preview-store/projects' TLDA_CLASSROOM_ROOMS_DIR='$DATA/preview-store/projects' TLDA_CLASSROOM_CLIENT_LOG='$DATA/preview-store/classroom-client.log' exec node --import tsx server/classroom-server.mjs --i-am-tlda-cli" \
    5179
elif owns_listener preview; then
  launch preview "unified-server.mjs --i-am-tlda-cli (preview)" \
    "$PREVIEW_SECRETS cd '$CHECKOUT/server' && PORT=5179 TLDA_CONFIG_DIR='$DATA/preview-store/config' TLDA_FLEET_DB='$DATA/preview-store/config/fleet.db' PROJECTS_DIR='$DATA/preview-store/projects' TLDA_STATIC_DIR='$DATA/preview-store/static-site' TLDA_LIVE_STORE_URL=http://127.0.0.1:5176 exec node --import tsx unified-server.mjs --i-am-tlda-cli" \
    5179
fi
if owns_listener static; then
launch static "serve-static-dir.mjs" \
  "cd '$CHECKOUT/server' && PORT=5180 TLDA_STATIC_DIR='$DATA/static-site' exec node serve-static-dir.mjs" \
  5180
fi
if owns_listener executor; then
launch executor "bin/build-executor.mjs" \
  "cd '$CHECKOUT' && TLDA_BUILD_EXECUTOR_ROOT='$DATA/executor-cache' TLDA_BUILD_EXECUTOR_PORT=7711 TLDA_BUILD_EXECUTOR_HOST=127.0.0.1 TLDA_BUILD_EXECUTOR_PROJECTS_DIR='$DATA/projects' $EXECUTOR_UTILITY exec node bin/build-executor.mjs" \
  7711
fi

# The preview-integration watch loop: polls member artifact selections and
# refreshes the preview file tree when the integration moves. Same core as the
# testing server's post-publish hook; the lockfile plus skip-if-unchanged make
# the two triggers overlap-safe. Holds no port (polls the filesystem and POSTs
# to the loopback receiver), so the port wait below is a no-op for it.
if owns_listener testing; then
WATCH_PREVIEW=""
[ "${IMAC_TESTING_PREVIEW_INTEGRATION:-}" = 1 ] && WATCH_PREVIEW="TLDA_PREVIEW_INTEGRATION=1"
launch preview-integration "bin/preview-integration-watch.mjs" \
  "cd '$CHECKOUT' && TLDA_CONFIG_DIR='$DATA/tlda-config' PROJECTS_DIR='$DATA/projects' $WATCH_PREVIEW TLDA_PREVIEW_ARTIFACT_STORE='$DATA/executor-cache' TLDA_PREVIEW_COURSE_PROJECT=$PREVIEW_COURSE_PROJECT TLDA_STATIC_DIR='$DATA/static-site' TLDA_PREVIEW_DESTINATION='$ROLE/config/deployments/imac-preview' TLDA_PREVIEW_HOST=http://127.0.0.1:5181 TLDA_PREVIEW_STATE='$DATA/static-site.integration-state.json' exec node bin/preview-integration-watch.mjs" \
  0
fi

# The Deepgram bridge, on loopback behind `tailscale serve /voice`. This box
# cannot hold TCP to the Fly voice box (it picks a direct path to the Fly
# machine's NAT endpoint that carries Tailscale probes but not connections),
# so the bridge runs here. --host keeps the key it holds off the office LAN.
# The key is read from a mode-600 file inside the loop, so it never appears on
# a command line. Voice is not the app: a missing key leaves the app booting
# and says plainly that voice is off.
VOICE_STATE=""
if owns_listener voice; then
  if [ -s "$ROLE/config/deepgram.key" ] && [ "$KEEP_VOICE" = --keep-voice ]; then
    retain_service voice 8180 || exit 1
    VOICE_STATE="voice bridge kept running"
  elif [ -s "$ROLE/config/deepgram.key" ]; then
    # Its working directory is the role, not the checkout: a deploy renames the
    # checkout away and deletes it once accepted, and a bridge kept running
    # across that must not stand in a deleted directory (role-stop.sh tells
    # this role's processes by their working directory).
    launch voice "deepgram-sdk-bridge.mjs (loopback :8180)" \
      "cd '$ROLE' && DEEPGRAM_API_KEY=\$(cat '$ROLE/config/deepgram.key') exec node '$CHECKOUT/bin/deepgram-runtime/deepgram-sdk-bridge.mjs' --port 8180 --host 127.0.0.1" \
      8180
    record_fingerprint voice
    VOICE_STATE="voice bridge running"
  else
    echo "role-start: VOICE IS OFF — $ROLE/config/deepgram.key is missing or empty, so the Deepgram bridge was not started" >&2
    VOICE_STATE="voice off (no Deepgram key in this root)"
  fi
fi
# The tunnel that carries the testing server's hosted MCP to OpenAI (the
# ChatGPT agent's tlda connection). It was started by hand, outside these
# loops, so the 2026-11-10 07:23 crash and reboot left it down and nothing
# brought it back. Its config, holding no secret, defaults to the client's
# usual path; its key, CONTROL_PLANE_API_KEY, comes from imac.env like the
# role's other deployment values. A root without the config or the client
# boots without it and says so. Holds no port.
TUNNEL_STATE=""
if owns_listener testing; then
  TUNNEL_CONFIG="${IMAC_HOSTED_TUNNEL_CONFIG:-$HOME/.config/tunnel-client/tlda-hosted.yaml}"
  if [ ! -f "$TUNNEL_CONFIG" ]; then
    TUNNEL_STATE="hosted MCP tunnel off (no $TUNNEL_CONFIG)"
  elif ! TUNNEL_CLIENT=$(command -v tunnel-client); then
    TUNNEL_STATE="hosted MCP tunnel off (tunnel-client is not on PATH)"
  else
    launch tunnel "tunnel-client (hosted MCP)" "exec '$TUNNEL_CLIENT' run --config '$TUNNEL_CONFIG'" 0
    TUNNEL_STATE="hosted MCP tunnel running"
  fi
  case "$TUNNEL_STATE" in *off*) echo "role-start: ${TUNNEL_STATE}" >&2 ;; esac
fi
echo "role-start: this root's loops ($ROLE_LISTENERS) are running, $BROKER_STATE${VOICE_STATE:+, $VOICE_STATE}${TUNNEL_STATE:+, $TUNNEL_STATE}; publish with role-serve.sh, check with role-status.sh"

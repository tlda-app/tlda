#!/bin/bash
# Brings the cached tlda checkout ($1) to origin's main at session start.
#
# The environment's setup script clones tlda once, into the environment's
# cache, and the cache is rebuilt only when the setup script changes or after
# about seven days. The hook and the tlda MCP server run that checkout, so
# without this a session runs whatever revision the last cache build cloned.
# Run by the SessionStart hook wrapper setup.sh writes, before it runs the
# hook. Then, whatever happened to the checkout, its npm dependencies are
# installed unless the last complete install was of its package-lock.json
# (install-deps.sh --if-needed), so an install that failed in one session is
# retried in the next. Prints one status line; never fails the session: when
# the fetch, the reset or the install fails, the line says so.
#
# The reset below can replace this file while it runs. git writes a new file
# rather than rewriting the old one in place, so this run keeps reading the
# revision it started from.
update_checkout() {
  local repo=$1 at before after out checkout
  at=$(date -u +%H:%M:%SZ)
  if ! before=$(git -C "$repo" rev-parse HEAD 2>/dev/null); then
    echo "tlda checkout: $repo is not a git checkout; not updated"
    return 0
  fi
  if ! out=$(git -C "$repo" fetch --quiet --depth 1 origin main 2>&1); then
    checkout="fetching origin main failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
  else
    after=$(git -C "$repo" rev-parse FETCH_HEAD)
    if [ "$after" = "$before" ]; then
      checkout="${before:0:9}, current with origin main at $at"
    elif ! out=$(git -C "$repo" reset --quiet --hard FETCH_HEAD 2>&1); then
      checkout="reset to origin main ${after:0:9} failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
    else
      checkout="updated ${before:0:9} to origin main ${after:0:9} at $at"
    fi
  fi
  local head deps
  head=$(git -C "$repo" rev-parse --short=9 HEAD)
  if ! out=$(bash "$repo/scripts/claude-cloud-worker/install-deps.sh" --if-needed "$repo" 2>&1); then
    deps="; installing its dependencies failed ($(printf '%s' "$out" | tail -n 1)): they are not verified for $head and the tlda MCP server may not start; the next session installs again"
  elif [ "$(printf '%s' "$out" | tail -n 1)" = installed ]; then
    deps="; dependencies installed for $head"
  else
    deps=''
  fi
  echo "tlda checkout: $checkout$deps"
}
update_checkout "$1"
exit 0

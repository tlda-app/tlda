#!/bin/bash
# Brings the cached tlda checkout ($1) to origin's main at session start.
#
# The environment's setup script clones tlda once, into the environment's
# cache, and the cache is rebuilt only when the setup script changes or after
# about seven days. The hook and the tlda MCP server run that checkout, so
# without this a session runs whatever revision the last cache build cloned.
# Run by the SessionStart hook wrapper setup.sh writes, before it runs the
# hook. Prints one status line; never fails the session: when the fetch, the
# reset or the dependency install fails, the line says so and what still runs.
#
# The reset below can replace this file while it runs. git writes a new file
# rather than rewriting the old one in place, so this run keeps reading the
# revision it started from.
update_checkout() {
  local repo=$1 at before lock_before after out deps=''
  at=$(date -u +%H:%M:%SZ)
  if ! before=$(git -C "$repo" rev-parse HEAD 2>/dev/null); then
    echo "tlda checkout: $repo is not a git checkout; not updated"
    return 0
  fi
  lock_before=$(git -C "$repo" rev-parse HEAD:package-lock.json 2>/dev/null || true)
  if ! out=$(git -C "$repo" fetch --quiet --depth 1 origin main 2>&1); then
    echo "tlda checkout: fetching origin main failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
    return 0
  fi
  after=$(git -C "$repo" rev-parse FETCH_HEAD)
  if [ "$after" = "$before" ]; then
    echo "tlda checkout: ${before:0:9}, current with origin main at $at"
    return 0
  fi
  if ! out=$(git -C "$repo" reset --quiet --hard FETCH_HEAD 2>&1); then
    echo "tlda checkout: reset to origin main ${after:0:9} failed at $at ($(printf '%s' "$out" | tail -n 1)); still running ${before:0:9}"
    return 0
  fi
  if [ "$(git -C "$repo" rev-parse HEAD:package-lock.json 2>/dev/null || true)" != "$lock_before" ]; then
    if out=$(bash "$repo/scripts/claude-cloud-worker/install-deps.sh" "$repo" 2>&1); then
      deps='; package-lock.json changed, dependencies reinstalled'
    else
      deps="; package-lock.json changed and reinstalling dependencies failed ($(printf '%s' "$out" | tail -n 1)), so the installed ones are from ${before:0:9}"
    fi
  fi
  echo "tlda checkout: updated ${before:0:9} to origin main ${after:0:9} at $at$deps"
}
update_checkout "$1"
exit 0

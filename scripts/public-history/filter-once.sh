#!/bin/sh
# Filter one pinned commit of the private history into a publishable history.
# DRAFT: the rules below are the ones Skip decided; the guidance form and
# anything the scan flags are still his to settle. It never touches a remote.
#
#   filter-once.sh SOURCE PIN WORKDIR AGENTS_BLOB CLAUDE_BLOB
#
# SOURCE      a repository path or bundle to clone from (cloned, never modified)
# PIN         the commit to filter; the result is refs/heads/main in WORKDIR/stage.git
# AGENTS_BLOB the one AGENTS.md every commit gets (must exist in SOURCE)
# CLAUDE_BLOB the one CLAUDE.md every commit gets, also used for the uploaded copies
#
# Rules (each with the decision behind it):
#   - root AGENTS.md and CLAUDE.md are one version in every commit; a commit
#     that had no such file still has none (#4155074);
#   - mcp-server/fleet-data/uploads/CLAUDE-*.md get the CLAUDE.md version, by
#     path, as the published history did (no decision; spill from the rule above);
#   - scratch/ is dropped from every commit (#4155022, #8684388);
#   - the 13 root working notes Skip ruled out on 2026-10-23 are dropped from
#     every commit (#9730965);
#   - nothing else changes and no commit is pruned (#4154798);
#   - abbreviated commit ids in messages are rewritten (git-filter-repo default).
# Writes WORKDIR/old-commit-ids.txt (the pre-filter ids, for the pre-push guard)
# and WORKDIR/source-commit-ids.txt (every commit in SOURCE, for translate-ids.py)
# beside git-filter-repo's commit-map. All are private artifacts.
set -eu
[ $# -eq 5 ] || { echo "usage: filter-once.sh SOURCE PIN WORKDIR AGENTS_BLOB CLAUDE_BLOB" >&2; exit 2; }
SOURCE=$1 PIN=$2 WORK=$3 AGENTS_BLOB=$4 CLAUDE_BLOB=$5
command -v git-filter-repo >/dev/null 2>&1 || { echo "git-filter-repo is not on PATH ($PATH)" >&2; exit 2; }
[ ! -e "$WORK/stage.git" ] || { echo "$WORK/stage.git already exists; use a fresh WORKDIR" >&2; exit 2; }
mkdir -p "$WORK"
git clone --quiet --mirror --no-local "$SOURCE" "$WORK/stage.git"
cd "$WORK/stage.git"
PIN=$(git rev-parse --verify "$PIN^{commit}")
for blob in "$AGENTS_BLOB" "$CLAUDE_BLOB"; do
  [ "$(git cat-file -t "$blob" 2>/dev/null)" = blob ] || { echo "guidance blob $blob is not a blob in $SOURCE" >&2; exit 2; }
done
# Every commit the source holds, so ids of commits left out can be reported, not guessed.
git rev-list --all > "$WORK/source-commit-ids.txt"
# Only the pinned history goes in; every other ref is removed before filtering.
git for-each-ref --format='%(refname)' | while read -r ref; do git update-ref -d "$ref"; done
git update-ref refs/heads/main "$PIN"
git symbolic-ref HEAD refs/heads/main
git filter-repo --force --refs refs/heads/main \
  --prune-empty never --prune-degenerate never \
  --file-info-callback "
import re
ROOT_NOTES = {
  b'the-list.md', b'skip-pa-handoff.md', b'course-decision-history.md',
  b'marking-why-report.md', b'teaching-system-reliability-plan.md',
  b'class-app-assessment-20261009.md', b'modes-survey.md', b'edit-loop-watch-state.md',
  b'course-release-proposal.md', b'course-tooling-worklist.md', b'modes-design-note.md',
  b'modes-implementation-report.md', b'TODO.md', b'.CLAUDE.md',
}
DROP_DIRS = (b'scratch/', b'.evidence/', b'.fleet-verification/')
if filename in (b'scratch', b'.evidence', b'.fleet-verification') or filename.startswith(DROP_DIRS) or filename in ROOT_NOTES:
  return (None, mode, blob_id)
if filename == b'AGENTS.md':
  return (filename, mode, b'$AGENTS_BLOB')
if filename == b'CLAUDE.md' or re.fullmatch(rb'mcp-server/fleet-data/uploads/CLAUDE-[^/]*\.md', filename):
  return (filename, mode, b'$CLAUDE_BLOB')
return (filename, mode, blob_id)"
awk 'NR > 1 && $1 != $2 { print $1 }' filter-repo/commit-map | grep -v '^0\{40\}$' > "$WORK/old-commit-ids.txt"
echo "filtered: $WORK/stage.git main $(git rev-parse refs/heads/main) from $PIN"
echo "old ids:  $WORK/old-commit-ids.txt ($(wc -l < "$WORK/old-commit-ids.txt") commits)"
echo "map:      $WORK/stage.git/filter-repo/commit-map"

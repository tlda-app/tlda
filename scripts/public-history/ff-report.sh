#!/bin/sh
# Fast-forward and ancestry report for a filtered history against what is public.
#
#   ff-report.sh GIT_DIR NEW_REF PUBLIC_REF [COMMIT_MAP OLD_COMMIT]
#
# Prints whether NEW_REF fast-forwards PUBLIC_REF, their merge base, and the
# commit counts on each side. With COMMIT_MAP (git-filter-repo's) and an old
# commit, it also prints that commit's image, so an exact reproduction of the
# published history can be checked (the image should equal PUBLIC_REF).
# Exit 0 when NEW_REF fast-forwards PUBLIC_REF, 1 when it does not.
set -eu
[ $# -eq 3 ] || [ $# -eq 5 ] || { echo "usage: ff-report.sh GIT_DIR NEW_REF PUBLIC_REF [COMMIT_MAP OLD_COMMIT]" >&2; exit 2; }
G=$1
NEW=$(git --git-dir "$G" rev-parse --verify "$2^{commit}")
PUB=$(git --git-dir "$G" rev-parse --verify "$3^{commit}")
BASE=$(git --git-dir "$G" merge-base "$NEW" "$PUB" 2>/dev/null || echo none)
AHEAD=$(git --git-dir "$G" rev-list --count "$PUB..$NEW")
BEHIND=$(git --git-dir "$G" rev-list --count "$NEW..$PUB")
echo "new        $NEW ($2)"
echo "public     $PUB ($3)"
echo "merge-base $BASE"
echo "new-only   $AHEAD commits; public-only $BEHIND commits"
if [ $# -eq 5 ]; then
  IMAGE=$(awk -v o="$5" '$1 == o { print $2 }' "$4")
  echo "image      ${IMAGE:-none} of old $5 ($([ "$IMAGE" = "$PUB" ] && echo "equals public" || echo "differs from public"))"
fi
if [ "$BASE" = "$PUB" ]; then
  echo "fast-forward: yes"
else
  echo "fast-forward: no (publishing this needs a force-push, which replaces $BEHIND public commits)"
  exit 1
fi

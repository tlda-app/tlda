#!/bin/bash
# Installs the app lane's generated Claude surface into this cloud session.
# Run by tailnet-hook.sh after the tailnet is up; its stdout reaches the
# session as context. Needs TLDA_FLEET_SERVER, TLDA_HOSTED_TOKEN and PROXY
# (the tailnet's HTTP proxy, host:port).
#
# The app lane's guidance surface: CLAUDE.md and skills/, regenerated on the
# guidance machine several times a day. Fetched fresh on every start, never
# cached with the environment, and installed as this session's user-scope
# ~/.claude/CLAUDE.md and ~/.claude/skills/<name>/. Skills written now load in
# this session; the CLAUDE.md text is also printed below, because user memory
# may already have been read when this hook runs.
[ -n "${TLDA_HOSTED_TOKEN:-}" ] || { echo "tlda app surface: not installed; TLDA_HOSTED_TOKEN is not set in this environment"; exit 0; }
set -uo pipefail
work=$(mktemp -d /tmp/tlda-app-surface.XXXXXX)
trap 'rm -rf "$work"' EXIT
code=$(curl -sS -m 30 --noproxy '' --proxy "http://$PROXY" \
  -H "Authorization: Bearer $TLDA_HOSTED_TOKEN" -D "$work/headers" -o "$work/bundle.tar.gz" -w '%{http_code}' \
  "$TLDA_FLEET_SERVER/mcp/hosted/app-surface" 2>"$work/curl.err")
if [ "$code" != 200 ]; then
  echo "tlda app surface: not installed at $(date -u +%H:%M:%SZ); GET $TLDA_FLEET_SERVER/mcp/hosted/app-surface answered HTTP ${code:-none}: $(head -c 300 "$work/bundle.tar.gz" 2>/dev/null)$(head -c 200 "$work/curl.err" 2>/dev/null). The previous ~/.claude/CLAUDE.md and skills are unchanged."
  exit 0
fi
header() { grep -i "^$1:" "$work/headers" | tail -1 | cut -d' ' -f2- | tr -d '\r'; }
want=$(header X-Tlda-Sha256); generated=$(header X-Tlda-Generated-At); source=$(header X-Tlda-Source)
got=$(sha256sum "$work/bundle.tar.gz" | cut -d' ' -f1)
if [ -z "$want" ] || [ "$want" != "$got" ]; then
  echo "tlda app surface: not installed; the bundle's sha256 is $got but the server named ${want:-none}. The previous ~/.claude/CLAUDE.md and skills are unchanged."
  exit 0
fi
# The bundle carries guidance text only: CLAUDE.md and the .md files of its
# skills (its generator writes nothing else). Anything else is refused.
others=$(tar -tzf "$work/bundle.tar.gz" 2>/dev/null | grep -v '/$' | grep -v '\.md$' | head -5 | tr '\n' ' ')
if [ -n "$others" ]; then
  echo "tlda app surface: not installed; the bundle (sha256 $got) holds entries that are not .md: $others. The previous ~/.claude/CLAUDE.md and skills are unchanged."
  exit 0
fi
mkdir -p "$work/x" && tar -xzf "$work/bundle.tar.gz" -C "$work/x" 2>"$work/tar.err" || {
  echo "tlda app surface: not installed; the bundle (sha256 $got) did not unpack: $(head -c 300 "$work/tar.err")"
  exit 0
}
# The bundle holds CLAUDE.md, and optionally skills/<name>/, at its root.
root="$work/x"
if [ ! -f "$root/CLAUDE.md" ]; then
  echo "tlda app surface: not installed; the bundle (sha256 $got) has no CLAUDE.md at its root. Its top level: $(ls -A "$root" | head -10 | tr '\n' ' '). The previous ~/.claude/CLAUDE.md and skills are unchanged."
  exit 0
fi

# All or nothing. Stage every item beside its destination, check the staged
# copy against the bundle, then swap each item in, keeping what it replaces.
# A failure at any step puts back what was there and says what failed.
claude="$HOME/.claude"
stage="$claude/.app-surface-stage.$$"; old="$claude/.app-surface-old.$$"
trap 'rm -rf "$work" "$stage" "$old"' EXIT
mkdir -p "$claude/skills" "$stage/skills" "$old/skills" || { echo "tlda app surface: not installed; could not create staging under $claude. Nothing was changed."; exit 0; }
items=("CLAUDE.md")
for dir in "$root"/skills/*/; do [ -d "$dir" ] && items+=("skills/$(basename "$dir")"); done
# The skills the previous install placed; any the bundle no longer has are
# retired from guidance and removed. Skills it never placed are not touched.
record="$claude/.app-surface-skills"
retired=()
if [ -f "$record" ]; then
  while IFS= read -r name; do
    [ -n "$name" ] && [ ! -d "$root/skills/$name" ] && [ -e "$claude/skills/$name" ] && retired+=("skills/$name")
  done < "$record"
fi
for item in "${items[@]}"; do
  cp -R "$root/$item" "$stage/$item" 2>>"$work/install.err" || { echo "tlda app surface: not installed; staging $item failed: $(head -c 300 "$work/install.err"). Nothing was changed."; exit 0; }
done
if ! diff -r "$root/CLAUDE.md" "$stage/CLAUDE.md" >/dev/null || { [ -d "$root/skills" ] && ! diff -r "$root/skills" "$stage/skills" >/dev/null; }; then
  echo "tlda app surface: not installed; the staged copy differs from the bundle (sha256 $got). Nothing was changed."
  exit 0
fi
moved=(); placed=()
rollback() {
  local item
  for item in ${placed[@]+"${placed[@]}"}; do rm -rf "${claude:?}/$item"; done
  for item in ${moved[@]+"${moved[@]}"}; do mv "$old/$item" "$claude/$item"; done
}
for item in "${items[@]}"; do
  if [ -e "$claude/$item" ]; then
    mv "$claude/$item" "$old/$item" 2>>"$work/install.err" || { rollback; echo "tlda app surface: not installed; moving the existing $item aside failed: $(head -c 300 "$work/install.err"). Everything was put back."; exit 0; }
    moved+=("$item")
  fi
  mv "$stage/$item" "$claude/$item" 2>>"$work/install.err" || { rollback; echo "tlda app surface: not installed; placing $item failed: $(head -c 300 "$work/install.err"). Everything was put back."; exit 0; }
  placed+=("$item")
done
for item in ${retired[@]+"${retired[@]}"}; do
  mv "$claude/$item" "$old/$item" 2>>"$work/install.err" || { rollback; echo "tlda app surface: not installed; removing the retired $item failed: $(head -c 300 "$work/install.err"). Everything was put back."; exit 0; }
  moved+=("$item")
done
skills=(); for item in "${items[@]:1}"; do skills+=("${item#skills/}"); done
gone=(); for item in ${retired[@]+"${retired[@]}"}; do gone+=("${item#skills/}"); done
{ printf '%s\n' ${skills[@]+"${skills[@]}"} > "$record.$$" && mv "$record.$$" "$record"; } 2>>"$work/install.err" || { rm -f "$record.$$"; rollback; echo "tlda app surface: not installed; recording the installed skills in $record failed. Everything was put back."; exit 0; }
echo "tlda app surface: installed ~/.claude/CLAUDE.md and ${#skills[@]} skills (${skills[*]-})${gone[*]+; removed retired skills (${gone[*]})} from $source, sha256 $got, generated $generated"
echo
echo "<app-lane-guidance source=\"$source\" sha256=\"$got\">"
cat "$claude/CLAUDE.md"
echo "</app-lane-guidance>"

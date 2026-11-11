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
mkdir -p "$work/x" && tar -xzf "$work/bundle.tar.gz" -C "$work/x" 2>"$work/tar.err" || {
  echo "tlda app surface: not installed; the bundle (sha256 $got) did not unpack: $(head -c 300 "$work/tar.err")"
  exit 0
}
# The bundle holds CLAUDE.md and skills/ at its root or one directory down.
root=$(dirname "$(find "$work/x" -maxdepth 2 -name CLAUDE.md -type f | head -1)")
if [ ! -f "$root/CLAUDE.md" ]; then
  echo "tlda app surface: not installed; the bundle (sha256 $got) holds no CLAUDE.md. Its top level: $(ls "$work/x" | head -10 | tr '\n' ' ')"
  exit 0
fi
mkdir -p "$HOME/.claude/skills"
cp "$root/CLAUDE.md" "$HOME/.claude/CLAUDE.md"
skills=()
if [ -d "$root/skills" ]; then
  for dir in "$root"/skills/*/; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    rm -rf "$HOME/.claude/skills/$name" && cp -R "$dir" "$HOME/.claude/skills/$name" && skills+=("$name")
  done
fi
echo "tlda app surface: installed ~/.claude/CLAUDE.md and ${#skills[@]} skills (${skills[*]}) from $source, sha256 $got, generated $generated"
echo
echo "<app-lane-guidance source=\"$source\" sha256=\"$got\">"
cat "$root/CLAUDE.md"
echo "</app-lane-guidance>"

# Setting up tlda from a Claude Code session

This file is written for the Claude Code session that sets up a person's
private tlda server. The person reached it through
[the chat half](start-here.md), which had them create the accounts, the two
keys and this cloud environment, and then type "set up tlda". Anything they
must do by hand is described there; this file only links to it.

## Instructions for the Claude reading this

You run everything; the person watches, answers two questions and clicks one
sign-in link.

- Say what each step is for in a sentence before running it.
- Verify each step before the next one. When a check fails, show the person
  what failed in plain words and fix that step; do not continue past it.
- Never print a key. Check variables by name only.
- Never add an `[http_service]` or `[[services]]` block to the Fly
  configuration: the server is reachable only inside the person's tailnet.

The commands below use three values: `TLDA`, the tlda checkout (`tlda/` when
the setup script cloned it, or the repository root when this environment's
repository is `tlda-app/tlda`); `APP`, the Fly app name chosen in step 2; and
`REGION`. Shell variables may not survive from one command to the next, so set
them at the start of each command, or write the values in.

## 1. Check the environment

```bash
TLDA=$(if [ -d tlda ]; then cd tlda && pwd; else pwd; fi); echo "TLDA=$TLDA"
for v in TS_AUTHKEY FLY_API_TOKEN; do [ -n "${!v:-}" ] && echo "$v: set" || echo "$v: MISSING"; done
command -v flyctl tailscale
flyctl apps list >/dev/null && echo "fly token: works"
```

A missing variable means step 7 of [the chat half](start-here.md#7-the-cloud-environment)
put it somewhere else, usually under Network secrets. Have them fix the
environment and start a new session.

## 2. Create the app and its disk

Ask which city they are near, and pick the closest region from
`flyctl platform regions`. Choose an app name that is free, for example
`tlda-` plus a few random characters.

```bash
APP=tlda-$(head -c3 /dev/urandom | od -An -tx1 | tr -d ' \n'); REGION=<region>
cd "$TLDA"
sed -e "s/^app = .*/app = \"$APP\"/" -e "s/^primary_region = .*/primary_region = \"$REGION\"/" \
  config/examples/fly-selfhost.toml > fly.toml
flyctl apps create "$APP"
flyctl volumes create tlda_data --app "$APP" --region "$REGION" --size 10 --yes
flyctl secrets set --app "$APP" --stage TS_AUTHKEY="$TS_AUTHKEY"
```

Verify: `flyctl volumes list --app "$APP"` shows `tlda_data`, and
`flyctl secrets list --app "$APP"` lists `TS_AUTHKEY`.

## 3. Deploy

`fly.toml` names the published image, `ghcr.io/tlda-app/tlda-selfhost:latest`,
so nothing is built here:

```bash
cd "$TLDA" && flyctl deploy --config fly.toml --app "$APP" --ha=false
flyctl machine list --app "$APP"
```

**Until that image is published** (the deploy cannot pull it), build from
this checkout instead. This is the step the published image replaces:

```bash
cd "$TLDA"
sed -i -e 's|^  image = |  # image = |' -e 's|^  # dockerfile = |  dockerfile = |' fly.toml
cp Dockerfile.selfhost.dockerignore .dockerignore
flyctl deploy --config fly.toml --app "$APP" --ha=false --depot=false
flyctl machine list --app "$APP"
```

`--depot=false` uses Fly's remote builder: the default builder, Depot, speaks
gRPC, which this session's proxy does not carry. The `cp` gives the build the
self-host context (full source) whether or not the builder reads the
Dockerfile's own ignore file; it changes only this session's clone. The image
is about 5 GB, mostly TeX Live, so the build takes a while.

A deploy updates a stopped machine but leaves it stopped: if the list shows
`stopped`, run `flyctl machine start <machine-id> --app "$APP"`.

Verify: `flyctl logs --app "$APP" --no-tail` shows
`[selfhost] ready — open https://<name>.<tailnet>.ts.net/`. That address is
the server's; the name may carry a suffix such as `-2` if the tailnet has
held earlier servers.

## 4. Join the tailnet and find the server

The session started before the server existed, so its SessionStart hook found
nothing. Run the hook again:

```bash
bash "$TLDA/scripts/claude-cloud-worker/tailnet-hook.sh"
```

Verify: its line reads `tlda tailnet: up as claude-… ; https://….ts.net/api/health …`
with `"ok":true`. Otherwise the line lists the peers it saw and what each
answered. Have the person open the server's address on their own device and
confirm the tlda index loads.

## 5. Let the server reach Claude cloud sessions

The server delivers chat to cloud sessions under a cloud machine named
`claude-cloud` (the name a session joins under unless `TLDA_CLOUD_MACHINE` says
otherwise), signed in to the person's Claude account.

```bash
# Adds cloudMachines.claude-cloud to the box's server.yaml, keeping the rest of
# the file, and prints the result. Carried as base64 so no quoting is nested.
SCRIPT=$(printf '%s' 'import { readFileSync, writeFileSync } from "node:fs"; import { parseDocument } from "yaml"; const p = "/data/config/server.yaml", d = parseDocument(readFileSync(p, "utf8")); d.setIn(["cloudMachines", "claude-cloud"], { provider: "claude", accountContext: "/data/claude-account" }); writeFileSync(p, d.toString()); console.log(d.toString())' | base64 | tr -d '\n')
flyctl ssh console --app "$APP" -C "sh -c 'cd /app && echo $SCRIPT | base64 -d | node --input-type=module'"
flyctl ssh console --app "$APP" --pty -C "sh -c 'mkdir -p /data/claude-account && CLAUDE_CONFIG_DIR=/data/claude-account claude auth login --claudeai'"
```

The login prints a sign-in link: give it to the person, and if the command
then asks for the code the page shows, ask them for that code. Then restart
so the server reads `server.yaml`:

```bash
flyctl machine restart "$(flyctl machine list --app "$APP" --json | node -pe 'JSON.parse(require("fs").readFileSync(0))[0].id')" --app "$APP"
```

Verify: after the restart, step 4's hook line again shows `"ok":true`.

## 6. Connect this session's `tlda` tools

The `tlda` MCP server started with the session and failed then, because there
was no server. If `/mcp` can reconnect it here, do so and call `login()`.
Otherwise tell the person: start one new session in this same environment and
type "continue tlda setup"; that session finds the server by itself. Carry on
from step 7 there, with `APP` from `flyctl apps list`.

Verify: `login()` succeeds.

## 7. Link a paper

Ask which paper: an Overleaf project (in Overleaf, **Menu → Git** gives the
clone address, and **Account Settings → Git Integration** makes a Git token),
a GitHub repository, or a starter paper to try tlda first. Projects live under
`/data/projects` so they survive restarts.

```bash
flyctl ssh console --app "$APP" -C 'sh -c "
  git clone <clone-address> /data/projects/<name> &&
  cd /data/projects/<name> &&
  TLDA_CONFIG_DIR=/data/config tlda project link <name> <main.tex>
"'
```

For a starter paper, create `/data/projects/hello-paper` with a short
`main.tex`, `git init` and commit it, then link it the same way.

Verify: the person opens the project from the tlda index and sees its pages.
[Using tlda](using-tlda.md) and [Overleaf access](overleaf-access.md) cover
sending edits back to Overleaf.

## 8. Check end to end

1. This session (or the new one from step 6) appears on the roster in tlda.
2. The person sends it a short chat message from tlda.
3. It receives the message and replies in tlda.

Then report to the person: their tlda address, the linked project, that an
agent answered them, how long setup took, and anything in this guide or
[the chat half](start-here.md) that failed or was unclear.

## Later: if tlda stops answering

Any session in this environment can check and restart the server:

```bash
flyctl status --app "$APP"
flyctl logs --app "$APP" --no-tail
flyctl ssh console --app "$APP" -C "curl -fsS http://127.0.0.1:5176/api/health"
flyctl machine restart <machine-id> --app "$APP"
```

To update, `flyctl deploy --config fly.toml --app "$APP"` from `$TLDA` pulls the newest
published image (on the source path, add `--depot=false` and it rebuilds from
the checkout). The deployed revision is at `/api/build-info`.

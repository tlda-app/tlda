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
- Keep what you tell the person short and plain. They need the address to
  open, the one question you are asking, and what failed if something did. Do
  not explain Fly, tailnets or licenses, and do not offer workarounds this guide
  does not give.
- Run nothing on the server that could wait forever without a `timeout` in
  front of it, and do not pipe it through `tail`: a retrying command then shows
  nothing until it is killed.

The commands below use three values: `TLDA`, the tlda checkout step 1 finds;
`APP`, the Fly app name chosen in step 2; and `REGION`. Shell variables may not
survive from one command to the next, so set them at the start of each command,
or write the values in.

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

Also check, by name, `TLDA_FRONTEND_URL` and `TLDA_TLDRAW_LICENSE_KEY`. If
neither is set, tell the person, once, the sentence in step 2 below, and ask
whether they can get a frontend address now: it is easier to set before the
server is built, and they will want it before step 7.

### If an earlier session started this setup

`TLDA_FLEET_SERVER` set in the environment means an earlier session reached
step 4. The account may hold several `tlda-…` apps; the server is the one whose
tailnet name matches:

```bash
NAME=${TLDA_FLEET_SERVER#https://}; NAME=${NAME%%.*}
for a in $(flyctl apps list --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).filter(a => a.Name.startsWith("tlda-") && a.Status === "deployed").map(a => a.Name).join(" ")'); do
  flyctl ssh console --app "$a" -C "tailscale status --self --peers=false" 2>/dev/null | grep -qw "$NAME" && echo "APP=$a"
done
```

Then see what is already done and pick up at the first step that is not:

```bash
flyctl secrets list --app "$APP"
flyctl ssh console --app "$APP" -C "sh -c 'curl -fsS http://127.0.0.1:5176/api/health; echo; grep -A3 cloudMachines /data/config/server.yaml; ls /data/claude-account; ls /data/projects'"
```

`cloudMachines.claude-cloud` in `server.yaml` and a `.credentials.json` in
`/data/claude-account` mean step 5 is done; an empty `/data/projects` means no
paper is linked. If the environment has `TLDA_FRONTEND_URL` or
`TLDA_TLDRAW_LICENSE_KEY` and the app's secrets lack it, set it as in step 2 and
redeploy as in step 3. A `fly.toml` is not kept between sessions: if `$TLDA`
lacks one, write it with step 2's `sed` line, using the app's name and region.

## 2. Create the app and its disk

If `flyctl apps list` already shows a `tlda-…` app, an earlier session started
this setup: reuse it as `APP`, skip `flyctl apps create`, use the region of its
`tlda_data` volume, and create the volume only if `flyctl volumes list` lacks
it. Otherwise ask which city they are near, and pick the closest region from
`flyctl platform regions`.

```bash
APP=tlda-$(head -c3 /dev/urandom | od -An -tx1 | tr -d ' \n'); REGION=<region>
cd "$TLDA"
sed -e "s/^app = .*/app = \"$APP\"/" -e "s/^primary_region = .*/primary_region = \"$REGION\"/" \
  config/examples/fly-selfhost.toml > fly.toml
flyctl apps create "$APP"
flyctl volumes create tlda_data --app "$APP" --region "$REGION" --size 10 --yes
flyctl secrets set --app "$APP" --stage TS_AUTHKEY="$TS_AUTHKEY"
[ -n "${TLDA_FRONTEND_URL:-}" ] && flyctl secrets set --app "$APP" --stage TLDA_FRONTEND_URL="$TLDA_FRONTEND_URL"
[ -n "${TLDA_TLDRAW_LICENSE_KEY:-}" ] && flyctl secrets set --app "$APP" --stage TLDA_TLDRAW_LICENSE_KEY="$TLDA_TLDRAW_LICENSE_KEY"
```

`TLDA_FRONTEND_URL` and `TLDA_TLDRAW_LICENSE_KEY` come from step 0 of
[the chat half](start-here.md): the canvas only works on an address the tldraw
license covers, so the server must know the frontend address it is read
through (it then accepts that origin) or have its own license key. If the
environment has neither, tell the person once, plainly, that the canvas may go
blank until they get a frontend address, and carry on.

Verify: `flyctl volumes list --app "$APP"` shows `tlda_data`, and
`flyctl secrets list --app "$APP"` lists `TS_AUTHKEY` and whichever of the two
above the environment has.

## 3. Deploy

`fly.toml` names the published image, `ghcr.io/tlda-app/tlda-selfhost:latest`,
so nothing is built here:

```bash
cd "$TLDA" && flyctl deploy --config fly.toml --app "$APP" --ha=false
flyctl machine list --app "$APP"
```

The image is public. Do not check for it by hand: it is an OCI image, and a
registry request that does not accept OCI manifests gets 404 for it. If the
deploy cannot pull it, report the deploy's own error.

A deploy updates a stopped machine but leaves it stopped: if the list shows
`stopped`, run `flyctl machine start <machine-id> --app "$APP"`.

Verify: `flyctl logs --app "$APP" --no-tail` shows
`[selfhost] ready — open https://<name>.<tailnet>.ts.net/`. That address is
the server's; the name may carry a suffix such as `-2` if the tailnet has
held earlier servers. If a frontend address was set, the next line is
`[selfhost] relay frontend URL: <frontend>?server=https://<name>.<tailnet>.ts.net`:
**that** is the address the person reads tlda at.

## 4. Join the tailnet and pin the server

Set `TLDA_FLEET_SERVER` to the address from step 3's `ready` line, without its
trailing `/`, so nothing has to discover the server (another tlda server on the
tailnet would otherwise be found instead), and run the hook again:

```bash
export TLDA_FLEET_SERVER=https://<name>.<tailnet>.ts.net
bash "$TLDA/scripts/claude-cloud-worker/tailnet-hook.sh"
```

Have them add that line, `TLDA_FLEET_SERVER=https://<name>.<tailnet>.ts.net`
with the real address, to the `tlda` environment's environment variables, so
every later session uses this server.

Verify: its line reads `tlda tailnet: up as claude-… ; https://….ts.net/api/health …`
with `"ok":true`. Otherwise the line lists the peers it saw and what each
answered.

Give the person the address to read tlda at: the `relay frontend URL` from
step 3's logs if a frontend address was set, otherwise the server's own
address. Have them open it on the device where they installed Tailscale and
confirm the tlda index loads. `TLDA_FLEET_SERVER` stays the server's own
address.

## 5. Let the server reach Claude cloud sessions

The server delivers chat to cloud sessions under a cloud machine named
`claude-cloud` (the name a session joins under unless `TLDA_CLOUD_MACHINE` says
otherwise), signed in to the person's Claude account.

```bash
# Adds cloudMachines.claude-cloud to the box's server.yaml, keeping the rest of
# the file, and prints the result. Carried as base64 so no quoting is nested.
SCRIPT=$(printf '%s' 'import { readFileSync, writeFileSync } from "node:fs"; import { parseDocument } from "yaml"; const p = "/data/config/server.yaml", d = parseDocument(readFileSync(p, "utf8")); d.setIn(["cloudMachines", "claude-cloud"], { provider: "claude", accountContext: "/data/claude-account" }); writeFileSync(p, d.toString()); console.log(d.toString())' | base64 | tr -d '\n')
flyctl ssh console --app "$APP" -C "sh -c 'cd /app && echo $SCRIPT | base64 -d | node --input-type=module'"
python3 "$TLDA/scripts/claude-cloud-worker/fly-claude-login.py" start "$APP"
```

It prints a sign-in link. Have them open it, sign in, and tell you the code
the page shows; then run:

```bash
python3 "$TLDA/scripts/claude-cloud-worker/fly-claude-login.py" code <code>
```

It exits 0 when the login succeeded. Then restart so the server reads
`server.yaml`:

```bash
flyctl machine restart "$(flyctl machine list --app "$APP" --json | node -pe 'JSON.parse(require("fs").readFileSync(0))[0].id')" --app "$APP"
```

Verify: after the restart, step 4's hook line again shows `"ok":true`.

## 6. Connect this session's `tlda` tools

The `tlda` MCP server started with the session and failed then, because there
was no server. If `/mcp` can reconnect it here, do so and call `login()`.
Otherwise tell the person: start one new session in this same environment and
type "continue tlda setup"; that session uses `TLDA_FLEET_SERVER`. Carry on
from step 7 there, with `APP` from `flyctl apps list`.

Verify: `login()` succeeds.

## 7. Link a paper

Ask which paper: an Overleaf project, a GitHub repository, or a starter paper
to try tlda first. Projects live under `/data/projects` so they survive
restarts.

### Getting the paper onto the server

**Overleaf.** Ask for the clone address only: in Overleaf, **Menu → Git**. It
looks like `https://git.overleaf.com/<project-id>`; people often paste the whole
`git clone https://git@git.overleaf.com/<project-id>` line, so keep just
`https://git.overleaf.com/<project-id>`. Git access needs a paid Overleaf plan
(theirs, their institution's, or the project owner's).

Overleaf needs a Git token, which must not pass through chat. Call
`request_credential` for host `git.overleaf.com`, type basic, and tell them:
username `git`, password a token from **Account Settings → Git Integration →
Generate token** (Overleaf shows it once). The proxy then supplies it to this
container, not to the server, so clone here and copy the checkout over:

```bash
W=$(mktemp -d) && cd "$W"
GIT_TERMINAL_PROMPT=0 git -c credential.helper= clone https://git.overleaf.com/<project-id> paper
grep -l '\\documentclass' paper/*.tex
tar czf paper.tgz -C paper .
flyctl ssh console --app "$APP" -C "mkdir -p /data/projects/<name>"
flyctl ssh sftp put paper.tgz /data/projects/<name>.tgz --app "$APP"
flyctl ssh console --app "$APP" -C "sh -c 'cd /data/projects/<name> && tar xzf ../<name>.tgz && rm ../<name>.tgz && git log -1 --oneline'"
```

A 403 saying "Overleaf now only supports Git authentication tokens" means the
saved credential is not a valid token (often the Overleaf password, or a
username other than `git`): call `request_credential` again and have them enter
a fresh token. The main file is the `.tex` with `\documentclass`; ask only if
there are several. The server cannot pull later Overleaf changes by itself,
since the token is saved only in this environment.

**GitHub.** A public repository can be cloned on the server directly with
`git clone <url> /data/projects/<name>`. A private one is cloned here with `gh`
and copied over as above.

**Starter paper.** Create `/data/projects/hello-paper` on the server with a
short `main.tex`, then `git init` and commit it there.

### Linking it

The server's daemon runs under the `loopback` environment, so the link names it;
without `--env loopback` the command looks for a daemon that does not exist and
retries without end:

```bash
flyctl ssh console --app "$APP" -C "sh -c 'cd /data/projects/<name> && TLDA_CONFIG_DIR=/data/config timeout 600 tlda --env loopback project link <name> <main.tex> </dev/null 2>&1; echo EXIT=\$?'"
```

`EXIT=0` and a `Viewer:` line mean it linked. It lists files the main file does
not include; those stay in the repository but are not part of the project.
Then wait for the first build:

```bash
flyctl ssh console --app "$APP" -C "sh -c 'for i in \$(seq 60); do s=\$(curl -fsS http://127.0.0.1:5176/api/projects); case \"\$s\" in *building*) sleep 10;; *) break;; esac; done; echo \"\$s\"'"
```

Verify: `buildStatus` is `success` with a page count, and the person opens the
project at the address from step 4 and sees its pages.
[Using tlda](using-tlda.md) and [Overleaf access](overleaf-access.md) cover
sending edits back to Overleaf.

## 8. Check end to end

1. This session (or the new one from step 6) appears on the roster in tlda.
   If `roster()` shows it `unknown` (after the session's worker restarted, or
   the server was redeployed), call `login()` again.
2. The person sends it a short chat message from tlda.
3. It receives the message and replies in tlda.

Then report to the person: the address they read tlda at, the linked project,
that an agent answered them, how long setup took, and anything in this guide or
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
published image. The deployed revision is at `/api/build-info`.

## Later: adding a frontend address

When the person gets a frontend address after setup:

```bash
flyctl secrets set --app "$APP" --stage TLDA_FRONTEND_URL=<frontend-address>
cd "$TLDA" && flyctl deploy --config fly.toml --app "$APP" --ha=false
```

Verify as in step 3: the logs print `[selfhost] relay frontend URL: …`, and that
is the address they read tlda at from now on. Have them add the same line to the
`tlda` environment's variables.

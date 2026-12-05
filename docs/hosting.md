# Hosting tlda

tlda can be served privately to friends and collaborators or deployed as the
project's live application. In both cases, clients select one complete named
environment and the server sits behind an explicit access boundary.

## The configuration shape

Each entry in `~/.config/tlda/daemon.yaml` under `environments.values` is a
complete `{ database, store, licenseKey }` record. `database` selects
fleet/chat/agent state; `store` selects document assets and shape sync. Choose
an entry with `environments.default`, `--env <name>`, or `TLDA_ENV=<name>`.

An entry may also carry `pages`, which says where the documents themselves
come from. `store` is the default and means a tlda server serves the pages as
well as the app. `files` means the pages are files beside the page asking for
them, which is what a published or previewed copy on a plain file server is;
that copy is flat, so a document's pages and its `page-info.json` sit at the
site root rather than under `/docs/<name>/`, and its `manifest.json` is written
by the publish step. Nothing the browser can see distinguishes the two, which is
why the environment has to say.

Do not manually compose a deployment from separate URL variables. The internal
`TLDA_SYNC_SERVER` value used by agent launch harnesses is not a hosting
interface.

## Private hosting for friends

1. Install tlda, Node, and the TeX build dependencies on the serving machine.
2. Define a named environment whose database and store axes point at that server.
3. Start the server with `tlda server start`.
4. Start exactly one `tlda daemon start --env <name>` for each environment
   whose source trees or agent sessions the machine owns.
5. Link a history-backed document with `tlda project link`, then use
   `tlda project share <name>` to print the reachable viewer URL.

When the configured server is already remote, `tlda project share` uses that origin.
It asks the destination whether it uses token login (`GET /api/auth/me` with no
credential: 200 means open, 401 means token). An open server gets the plain
project URL with no token in it; a token server gets the token-login link,
checked against that server; a server that cannot answer gets the plain URL,
the reason, and exit status 1, never a credential link.
For a local server it chooses, in order, an active Tailscale Funnel URL, a
Tailscale address, or a private LAN address. It refuses to present localhost as
a usable URL for another machine.

### Tailscale boundary

The preferred private setup is a tailnet. Run the application open inside that
private network with `tokenGating` left off in `server.yaml` (its default); the
tailnet is the authentication boundary. `tailscale serve` can put the local
server behind the machine's valid `.ts.net` HTTPS name.

### Invite a collaborator

Choose the collaborator's level before sending the project. The same levels are
described from the collaborator's side in
[Join a project](../README.md#join-a-project).

| Level | Host provides | Collaborator does |
| --- | --- | --- |
| **Browser collaborator** | Reachable project URL, network access when required, build environment, and agents | Accept the network invitation, open the URL, choose an identity, and work in the browser |
| **Local author** | Browser access plus the repository remote and ordinary Git permissions | Install tlda, clone the repository, link the checkout, and edit locally |
| **Local agent operator** | Local-author access plus the named tlda environment | Run a daemon for that environment and configure MCP in the paper directory |

For a browser collaborator on a private deployment:

1. Add the collaborator to the tailnet or other authenticated network.
2. Link the intended local or remote-backed project.
3. Open the real project and verify source editing, Yjs synchronization,
   persistence after reload, a successful rebuild, version history, and any
   configured remote push.
4. Run `tlda project share <name>` and confirm that the printed URL is reachable
   through the selected boundary.
5. Send the collaborator the project URL and any project-specific handoff or
   working document.

At that level, the collaborator installs nothing besides the private-network
client when one is required. They use the browser source editor and the host's
agents. Do not ask them to clone the repository, install tlda, or configure a
daemon unless they are deliberately moving to one of the local levels.

For a local agent operator, provide the name of the complete environment rather
than separate database and store URLs. In their paper directory they run:

```bash
tlda daemon start --env <host-config-name>
TLDA_ENV=<host-config-name> tlda config mcp-setup
```

Exactly one daemon may watch that environment on their machine.

### Funnel boundary

Funnel makes the selected `.ts.net` URL public. tlda's tokens protect ordinary
HTTP viewer routes, but not every fleet and daemon channel. They are not a
server security boundary. Use Funnel only behind an authenticating proxy or
when every reachable agent runs inside a locked-down container that cannot
reach anything you care about. Check the actual URL with
`tailscale funnel status`.

Never expose the standard server port publicly without an authenticated network
or proxy boundary. The application deliberately includes terminal and
agent-control surfaces.

### Providing agents for browser-only collaborators

A collaborator using only the browser can still work with agents, but those
agents must run on a machine whose daemon connects to the same tlda server. The
operator can provide that machine; it does not have to be the collaborator's
computer.

## Self-hosting on Fly.io (with Tailscale)

To host your own private tlda server on Fly.io without exposing any public port,
use the self-contained bundle shipped in this repository:

- `Dockerfile.selfhost` — published as `ghcr.io/tlda-app/tlda-selfhost` by the
  `selfhost-image` workflow; builds the viewer and packages Node 22, TeX Live
  (`latexmk`, `dvisvgm`, `latexdiff`), `nats-server`, Tailscale, the `tlda` CLI
  (`/usr/local/bin/tlda`), and `@anthropic-ai/claude-code` (`claude`, for
  dispatching follow-ups to Claude cloud workers) into one image with no private
  build payloads.
- `config/examples/fly-selfhost.toml` — Fly app template with a persistent
  volume mounted at `/data` and **no** `[http_service]` or `[[services]]`
  block, so nothing is reachable from the public internet.
- `scripts/fly-entrypoint-selfhost.sh` — joins your Tailscale tailnet via
  `TS_AUTHKEY`, runs `tailscale serve --bg --https=443 http://127.0.0.1:5176`,
  runs `tlda config init` on `/data/config` (idempotent across redeploys),
  points the served viewer config at your `.ts.net` HTTPS origin, and runs
  `nats-server`, `unified-server.mjs`, and `fleet-daemon.mjs` together.

### One-time Fly setup

Prerequisites: a [Fly.io](https://fly.io) account with `flyctl` (`fly`), and a
[Tailscale](https://tailscale.com) tailnet with HTTPS certificates enabled
(`tailscale.com` admin console → DNS → Enable HTTPS).

1. Clone this repository and copy the Fly template:

   ```bash
   git clone https://github.com/tlda-app/tlda
   cd tlda
   cp config/examples/fly-selfhost.toml fly.toml
   ```

2. Edit `fly.toml` to pick your own unique `app` name, `primary_region`, and
   `TS_HOSTNAME` (the machine name that will appear on your tailnet as
   `https://<TS_HOSTNAME>.<your-tailnet>.ts.net/`).

3. Create the app, persistent volume, and Tailscale auth secret, then deploy:

   ```bash
   fly apps create <your-app-name>
   fly volumes create tlda_data --app <your-app-name> --region <region> --size 10
   fly secrets set --app <your-app-name> TS_AUTHKEY="tskey-auth-..."
   fly deploy --config fly.toml
   ```

   `fly.toml` deploys the published `ghcr.io/tlda-app/tlda-selfhost:latest`.

   If you have a [tldraw license key](https://tldraw.dev/get-a-license/plans)
   covering your `<TS_HOSTNAME>.<your-tailnet>.ts.net` hostname (or want to
   remove the unlicensed check on a non-localhost domain), set it as an optional
   secret too:

   ```bash
   fly secrets set --app <your-app-name> TLDA_TLDRAW_LICENSE_KEY="..."
   ```

   To read through a separate static frontend instead (one serving the viewer
   from a domain its tldraw license covers), set its URL as
   `TLDA_FRONTEND_URL`. The server then accepts that origin for CORS and
   Chrome's Private Network Access preflight, and the logs print
   `<frontend-url>?server=https://<TS_HOSTNAME>.<your-tailnet>.ts.net`, the
   address to open.

4. Check `fly logs --app <your-app-name>` for `[selfhost] ready — open https://<TS_HOSTNAME>.<your-tailnet>.ts.net/` and verify health from any device on your tailnet:

   ```bash
   curl -fsS "https://<TS_HOSTNAME>.<your-tailnet>.ts.net/api/health"
   ```

   Expected: `"ok":true`, `"broker":"up"`, and your Fly machine listed in
   `"machines"`.

### Connecting Overleaf (or any Git paper repo) on the Fly box

Projects watched by the Fly box's daemon live on the persistent `/data` volume
so they survive restarts and redeploys. Clone the Overleaf (or GitHub) repo onto
`/data/projects/<name>` and link its root TeX file with `tlda project link`:

```bash
fly ssh console --app <your-app-name> -C 'sh -c "
  mkdir -p /data/projects &&
  git clone <OVERLEAF_OR_GIT_URL> /data/projects/<name> &&
  cd /data/projects/<name> &&
  TLDA_CONFIG_DIR=/data/config tlda --env loopback project link <name> main.tex
"'
```

The box's daemon runs under the `loopback` environment; without `--env loopback`
the link looks for a daemon socket that does not exist and retries without end.

For Overleaf, authenticate with an Overleaf Git token (over HTTPS) or deploy
key. See [Using tlda](using-tlda.md) for linking options and `tlda project merge`
to push accumulated edits back to Overleaf.

### Connecting Claude cloud agents (Claude Code on the web)

To let Claude Code on the web sessions join your private Fly tlda server over
Tailscale, read/edit your linked projects, and receive follow-up chat
notifications (see [Claude cloud worker integration](claude-cloud-workers.md)
for the full protocol):

1. **Declare `cloudMachines` in `/data/config/server.yaml` on the Fly box:**

   ```yaml
   cloudMachines:
     claude-cloud:
       provider: claude
       accountContext: /data/claude-account
       # Optional — add to spawn new cloud workers from tlda via cloud_launch():
       # launch:
       #   routineId: trig_EXAMPLE
       #   tokenEnv: TLDA_LAUNCH_TOKEN
   ```

2. **Authorize the server host's Claude account once** so `unified-server` can
   queue follow-up turns into existing cloud sessions:

   ```bash
   fly ssh console --app <your-app-name> -C \
     "mkdir -p /data/claude-account && CLAUDE_CONFIG_DIR=/data/claude-account claude auth login --claudeai"
   ```

   If you also want `cloud_launch` from inside tlda, create a Claude.ai launch
   routine using the cloud environment in step 3, set its bearer token as a Fly
   secret (`fly secrets set --app <your-app-name> TLDA_LAUNCH_TOKEN="..."`), and
   uncomment the `launch:` block above. Then list the machine ID and restart
   the machine (`fly machine list --app <your-app-name>`, then
   `fly machine restart <machine-id> --app <your-app-name>`).

3. **Configure a Claude.ai cloud environment** (attached to this repository or
   your paper repository) with:
   - Environment variables:
     - `TS_AUTHKEY=tskey-auth-...` (a **reusable, ephemeral** Tailscale auth key
       from the same tailnet — every cloud session starts userspace `tailscaled`
       with in-memory state). The session finds the server on the tailnet
       (see [Claude cloud worker integration](claude-cloud-workers.md)).
     - Optionally `TLDA_FLEET_SERVER=https://<TS_HOSTNAME>.<your-tailnet>.ts.net`
       to name the server instead, and `TLDA_CLOUD_MACHINE` for a cloud machine
       other than `claude-cloud`.
   - Setup script:

     ```bash
     bash scripts/claude-cloud-worker/setup.sh
     ```

4. **Verify end to end:** start a session in that cloud environment, confirm it
   joins your fleet (`login()` / appears on the roster), send it a chat from
   your tlda viewer, and confirm it receives the follow-up notice and replies.

### Setting up and administering with Claude

Someone with no prior familiarity with Fly.io, Tailscale or a terminal can set
all of this up by talking to Claude. In a chat on claude.ai they say:

> Follow docs/start-here.md in tlda-app/tlda.

That chat ([Start here](start-here.md)) guides the accounts, the two keys and
a Claude Code cloud environment; a Claude Code session in that environment
then follows [Setting up tlda from a Claude Code session](claude-cloud-setup.md)
to deploy the server, link a paper and check that a cloud agent answers.

If tlda ever stops answering later, the same Claude session can diagnose and
restart it directly without needing tlda itself to be up:

```bash
fly status --app <your-app-name>
fly logs --app <your-app-name> --no-tail
fly ssh console --app <your-app-name> -C "curl -fsS http://127.0.0.1:5176/api/health"
fly machine list --app <your-app-name>
fly machine restart <machine-id> --app <your-app-name>
```

## The message broker

A tlda server needs a NATS server (with JetStream) beside it. Daemons talk to
the server through it, and agents are notified through it; without it the
server still serves documents, but no daemon connects and no agent is notified,
and the server says so in its log at startup. Clients need nothing extra: the
daemon and the MCP reach the broker through the server's own origin, at
`/nats`. See [The fleet message broker](messaging-broker.md) for the design.

On a local machine (and inside `Dockerfile.selfhost`), this is automatic once
`nats-server` (2.11 or later) is on `PATH`: `tlda config init` writes
`~/.config/tlda/broker/nats-server.conf`, generates a private `broker/password`,
and adds the matching `broker:` block to `server.yaml`; `tlda server start`
starts `nats-server` automatically when nothing is listening on its loopback
ports.

For a custom or launchd/systemd-supervised host where you manage the broker
yourself:

1. Install `nats-server` (2.11 or later) on the serving machine.
2. Copy `config/examples/nats-server.conf`, replacing `@PORT@` and
   `@WEBSOCKET_PORT@` with two free loopback ports, `@STORE_DIR@` with a
   directory on persistent storage, and `@SERVER_PASSWORD@` with a password of
   letters, digits, `-` and `_`. Run `nats-server -c <that file>` under the same
   supervision as the tlda server.
3. Add to the server's `server.yaml`:

   ```yaml
   broker:
     url: nats://127.0.0.1:<port>
     user: tlda-server
     passwordEnv: TLDA_BROKER_PASSWORD
     clientWebsocketUrl: ws://127.0.0.1:<websocket port>
     maxBytes: 268435456
     maxAge: 168h
     duplicateWindow: 2m
     ackWait: 30s
   ```

   and set `TLDA_BROKER_PASSWORD` to the same password in the tlda server's
   environment.

Check it: the server log says `[broker] connected` and then
`[broker] daemon link started`, and a running daemon logs
`[broker] connected to .../nats`.

## Optional services

tlda runs without either service below. Browser voice remains available without
Deepgram, and ordinary document collaboration works without LiveKit.

### Deepgram

Deepgram is an alternative voice backend that happens to work better than
browser voice. Create an API key in a Deepgram project, then export
`DEEPGRAM_API_KEY` in the tlda server process environment. The key does not
belong in `daemon.yaml` or client-side configuration.

A server may run the bridge beside itself and expose it through its
authenticated, same-origin `/voice/deepgram-sdk` WebSocket.

Check setup without exposing the key:

```bash
curl -fsS https://<host>/api/voice/backends
```

A configured server includes `{"value":"deepgram-sdk","label":"Deepgram"}` in
the returned `backends` array, and the Settings voice-backend selector includes
Deepgram. Without the secret, that option is absent. On 2026-07-27 this check
passed on both project Fly environments; an end-to-end transcription was not
performed as part of this documentation audit.

### LiveKit

LiveKit enables the document's mic/camera room controls, spatial remote audio,
and remote video shapes. Create a LiveKit Cloud project (or provide an
equivalent self-hosted server) and obtain its WebSocket URL, API key, and API
secret. For another deployment, set those
three variables in the tlda server process environment.

Check setup without exposing credentials:

```bash
curl -fsS https://<host>/api/livekit/config
```

Success is `{"configured":true,"url":"wss://..."}`. Missing configuration
returns `{"configured":false,...}`, and the room controls cannot obtain a join
token. On 2026-07-27 configuration and token issuance were checked on both
project Fly environments; a two-participant media call was not performed as
part of this documentation audit.

## Multi-machine rule

The daemon is the bridge to files and sessions on its own machine. If a daemon
route is unavailable, operations needing that machine fail with 503; the server
must not process a same-named local path as a fallback. Exactly one daemon may
watch a given environment on one machine.

## The page cache is the search budget, and a large read spends all of it

On a small host, **the database's hot pages living in RAM is what makes search usable**, and that
cache is a shared resource with no reservation. Any large sequential read evicts it — a database
copy, a whole-book render, a big log scan — and everything that was warm goes to disk afterwards.

Measured on the deployed box, 2026-09-12:

| | |
|---|---|
| machine RAM | 3.9 GB |
| held by `unified-server` + the search child | **2.0 GB** (1364 MB + 595 MB RSS) |
| page cache, consequently | **~2.0 GB, and it cannot grow** |
| fleet store on disk | **13.1 GB** |

**So at best about 15% of the store can be cached.** Search was usable only because the working
set happened to fit. A `VACUUM INTO` producing a 12.7 GB copy wrote straight through that cache
and flushed it; afterwards `/proc/pressure/io` showed `full avg10=42` — **every task on the box
stalled on I/O over 40% of the time** — and the fleet's search and thread tools were unusable for
roughly forty minutes. The copy itself took ten minutes; the consequence outlasted it by four
times that, and did not track load at all, because load is a CPU measure and this is not a CPU
problem.

**It recovers on its own.** Once the working set had been read back, `/proc/pressure/io` fell to
`avg10=0.00`, block-in to zero, and every query shape returned in 0.5–1.5s — including a text
search that had been timing out at 30s. **So the cost is transient, not a new steady state**: a
large sequential read buys roughly half an hour of unusable search and then it comes back.

Two warnings about watching that recovery, both learned by getting it wrong:

- **Rising block-in during recovery is the cache refilling, not thrashing.** It was read here as
  evidence of *deterioration* and reported as "not recovering", fifteen minutes before it
  recovered fully. The traffic is the repair.
- **`avg300` lags and will still be climbing while `avg10` has already gone to zero.** Read the
  short window to know where you are now, and the long one only to know where you have been.

**Before any large read on a host like this, check RAM, not only disk.** Free space says whether
the operation can complete; free *memory* says what it will cost everyone else while it runs and
after it finishes. Disk headroom was checked beforehand here and was fine; memory was not
considered at all.

**Diagnosing it:** a CPU-starved process sits in `R` burning cycles; an I/O-starved one sits in
**`D`** with its CPU time barely advancing. `/proc/pressure/io` distinguishes them in one read,
and `vmstat`'s `bi` column shows sustained block-in. **Load average will not** — it was falling
while the failure stayed flat, which defeated two separate diagnoses before anyone measured
memory.

**The structural point outlives the incident:** the store is 3.3× the machine's RAM and 6.5× the
cache it can ever have. That ratio only worsens as the corpus grows, so the eviction is a trigger
rather than the cause — the next large read reproduces it with no `VACUUM` involved. Sizing the
host, or keeping the store off it, is the actual fix; scheduling around it is not.

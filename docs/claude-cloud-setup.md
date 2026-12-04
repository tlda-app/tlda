# Claude Cloud + tlda Setup Guide (`tlda-fly`)

This guide sets up the **`tlda-fly`** environment (a private Fly.io + Tailscale
tlda server wired for Claude Code on the web agents and an Overleaf or Git
paper). It is written so a person who has never used Fly.io, Tailscale, Overleaf
Git, or tlda can open Claude (on the web or locally) and say:

> Let's set up `tlda-app/tlda`'s `tlda-fly` environment.

or:

> Take a look at the Claude Cloud + tlda instructions in `tlda-app/tlda` on GitHub. Let's do it.

## Instructions for the AI assistant

Assume the user does **not** know Fly.io, Tailscale, Overleaf Git, or tlda
internals. Do **not** dump a long list of environment variables or CLI commands
all at once.

- Explain what you are building in two plain sentences before touching anything.
- Ask **one small question or prerequisite at a time**, with direct links and
  plain explanations of why it is needed.
- Never hardcode or point the user at someone else's website or server.
- Verify each stage (health check, rendered paper, cloud agent join + reply)
  before moving to the next.
- Never expose any public `[http_service]` or `[[services]]` port on Fly.io:
  all access stays private inside the user's own Tailscale tailnet.

---

## Stage 0: Orient and ask the user (before running anything)

Start by explaining the setup in plain language:

1. **A private tlda server on Fly.io** that builds and serves their LaTeX
   papers, locked behind their own private **Tailscale** network (nothing open
   to the public internet).
2. **Claude Code on the web (Claude cloud agents)** connected to that private
   server over Tailscale so agents can read, discuss, and edit the paper with
   them in tlda.

Then ask these three questions (one or two at a time, gently):

1. **Where should the tlda web frontend live?**
   - **Option A (simplest, no separate website):** Served directly from the Fly
     server over Tailscale (`https://<name>.<tailnet>.ts.net/`). Works on any
     device signed into their Tailscale account; without a tldraw license key
     for their `.ts.net` hostname, tldraw shows its unlicensed banner.
   - **Option B (separate static relay frontend — e.g. a shared GitHub Pages
     `/tlda/` host carrying a domain-bound tldraw license key):** Ask for the
     frontend URL (for example `https://<their-or-shared-host>/tlda/`). You will
     set `TLDA_FRONTEND_URL` on the Fly box so its CORS and Private Network
     Access headers accept that origin, and the user will open
     `<frontend-url>?server=https://<name>.<tailnet>.ts.net` in their browser
     (clicking **Allow** once on Chrome's *Local Network Access* prompt).
   - *Note on tldraw license:* Under Option B, the license key belongs to the
     frontend domain (nothing extra needed on Fly). Under Option A, if they have
     a [tldraw license key](https://tldraw.dev/get-a-license/plans) for their
     `.ts.net` hostname, collect it later as `TLDA_TLDRAW_LICENSE_KEY`.

2. **Which paper do they want to connect first?**
   - An **Overleaf** project (you will walk them through getting its Git URL
     and Git token in Stage 2),
   - A **GitHub** (or other Git) repository, or
   - A small **test `.tex` paper** you create for them so they can try tlda
     before connecting a real paper.

3. **Do they already have Fly.io and Tailscale accounts, or should you walk them
   through creating them?**

---

## Stage 1: Deploy the private Fly.io + Tailscale tlda server

Walk the user through these two prerequisites one at a time:

1. **Tailscale (free personal account):**
   - Sign up at `https://tailscale.com` and install Tailscale on the computer or
     tablet they will use to read tlda.
   - In the Tailscale admin console → **DNS**, click **Enable HTTPS** (this
     lets `tailscale serve` issue automatic HTTPS certificates for their
     `.ts.net` address).
   - In **Settings → Keys**, generate an auth key with **Reusable** and
     **Ephemeral** checked, and paste it to you (`TS_AUTHKEY`). One reusable
     ephemeral key works for both the Fly server and Claude cloud sessions.

2. **Fly.io:**
   - Sign up at `https://fly.io` (they will need a payment method on file for a
     small Fly machine + 10 GB persistent volume).
   - Either install `flyctl` locally and run `fly auth login`, or create a
     deploy token at `https://fly.io/user/personal_access_tokens` and provide it
     as `FLY_API_TOKEN`.

Once you have `FLY_API_TOKEN` (or logged-in `flyctl`) and `TS_AUTHKEY`, deploy
the self-contained bundle from this repository:

- `Dockerfile.selfhost` — packages Node 22, TeX Live (`latexmk`, `dvisvgm`,
  `latexdiff`), `nats-server`, Tailscale, the `tlda` CLI
  (`/usr/local/bin/tlda`), and `@anthropic-ai/claude-code` (`claude`, needed to
  deliver follow-up chat messages to Claude cloud sessions).
- `config/examples/fly-selfhost.toml` — mounts a 10 GB persistent volume at
  `/data` and defines **no** `[http_service]` or `[[services]]` block.
- `scripts/fly-entrypoint-selfhost.sh` — joins the user's tailnet via
  `TS_AUTHKEY`, configures `tailscale serve --bg --https=443 http://127.0.0.1:5176`,
  initializes `/data/config` on first boot (idempotent across redeploys), and
  starts `nats-server`, `unified-server.mjs`, and `fleet-daemon.mjs`.

Steps to run:

```bash
git clone https://github.com/tlda-app/tlda
cd tlda
cp config/examples/fly-selfhost.toml fly.toml
```

Edit `fly.toml` to set a unique `app` name, `primary_region`, and `TS_HOSTNAME`
(the short machine name that becomes `https://<TS_HOSTNAME>.<tailnet>.ts.net/`).
Keep zero `[http_service]` / `[[services]]` blocks. Then run:

```bash
fly apps create <your-app-name>
fly volumes create tlda_data --app <your-app-name> --region <region> --size 10
fly secrets set --app <your-app-name> TS_AUTHKEY="<their-ts-authkey>"
# If using Option B (a separate static relay frontend), allow its origin for
# cross-origin CORS + Chrome Private Network Access preflight:
# fly secrets set --app <your-app-name> TLDA_FRONTEND_URL="https://<frontend-host>/tlda/"
# Or under Option A, if they provided a tldraw license key for their .ts.net host:
# fly secrets set --app <your-app-name> TLDA_TLDRAW_LICENSE_KEY="<key>"
fly deploy --config fly.toml
```

Verify Stage 1 before moving on:

1. Check `fly logs --app <your-app-name>` for
   `[selfhost] ready — open https://<TS_HOSTNAME>.<tailnet>.ts.net/`.
2. Check health inside the machine:

   ```bash
   fly ssh console --app <your-app-name> -C "curl -fsS http://127.0.0.1:5176/api/health"
   ```

   Confirm `"ok":true`, `"broker":"up"`, and the Fly machine appears under
   `"machines"`.
3. Ask the user to open tlda in their browser and confirm the index page loads:
   - Under **Option A:** open `https://<TS_HOSTNAME>.<tailnet>.ts.net/`.
   - Under **Option B:** open
     `<TLDA_FRONTEND_URL>?server=https://<TS_HOSTNAME>.<tailnet>.ts.net` (the
     relay saves their server URL in browser storage so subsequent links work
     automatically; in Chrome, click **Allow** on the one-time *Local Network
     Access* prompt so the static page can reach their Tailscale IP).

---

## Stage 2: Connect the paper (Overleaf, GitHub, or starter paper)

Keep all paper repositories under `/data/projects/` on the Fly persistent volume
so they survive restarts and redeploys.

- **If using Overleaf:** Tell the user to open their Overleaf project, click
  **Menu → Git**, copy the Git clone URL, and generate an Overleaf Git
  authentication token (Overleaf Account Settings → Git Integration).
- **If using GitHub or another Git remote:** Get the repository URL (and token
  or deploy key if private).
- **If starting with a test paper:** Create `/data/projects/hello-paper` with a
  minimal `main.tex`, initialize Git, and commit it.

Clone and link the project on the Fly box:

```bash
fly ssh console --app <your-app-name> -C 'sh -c "
  mkdir -p /data/projects &&
  git clone <REPO_OR_OVERLEAF_URL> /data/projects/<project-name> &&
  cd /data/projects/<project-name> &&
  TLDA_CONFIG_DIR=/data/config tlda project link <project-name> <main.tex>
"'
```

Verify Stage 2 before moving on:

- Confirm the project builds cleanly and ask the user to open it in their
  browser and verify the rendered PDF/SVG pages appear.
- Note: Overleaf authentication details and `tlda project merge` (for pushing
  edits back to Overleaf) are documented in [Using tlda](using-tlda.md) and
  [Overleaf access](overleaf-access.md).

---

## Stage 3: Connect Claude cloud agents (Claude Code on the web)

This is what lets Claude Code on the web sessions join the user's private tlda
server, read and edit their paper, and receive chat notifications automatically
(see [Claude cloud worker integration](claude-cloud-workers.md) for protocol
details).

### 3a. Configure `cloudMachines` on the Fly box

Add a `cloudMachines` block to `/data/config/server.yaml` on the Fly volume:

```yaml
cloudMachines:
  claude-cloud:
    provider: claude
    accountContext: /data/claude-account
    # Optional — add later if they want to spawn new cloud workers from inside tlda:
    # launch:
    #   routineId: trig_EXAMPLE
    #   tokenEnv: TLDA_LAUNCH_TOKEN
```

### 3b. One-time Claude login on the Fly box

Explain to the user that the Fly server needs one interactive sign-in to their
Claude account so it can deliver follow-up chat messages to their Claude cloud
sessions. Run:

```bash
fly ssh console --app <your-app-name> -C \
  "mkdir -p /data/claude-account && CLAUDE_CONFIG_DIR=/data/claude-account claude auth login --claudeai"
```

Have the user open the authorization URL it prints, sign in to their Claude
account, and complete the login. Then restart the Fly machine so `unified-server`
loads the updated `server.yaml` (list machines first to pick the exact machine
ID):

```bash
fly machine list --app <your-app-name>
fly machine restart <machine-id> --app <your-app-name>
```

### 3c. Configure the Claude.ai cloud environment

Give the user these exact values to paste into a new Claude Code on the web
**Cloud Environment** (attached to `tlda-app/tlda` or their paper repository):

- **Environment variables:**
  - `TLDA_FLEET_SERVER` = `https://<TS_HOSTNAME>.<your-tailnet>.ts.net`
  - `TLDA_CLOUD_MACHINE` = `claude-cloud`
  - `TS_AUTHKEY` = `<their reusable, ephemeral Tailscale auth key>`
- **Setup script:**

  ```bash
  bash scripts/claude-cloud-worker/setup.sh
  ```

  *(If the cloud environment is attached only to a separate paper repo rather
  than `tlda-app/tlda`, first clone `https://github.com/tlda-app/tlda` into a
  tools folder such as `~/tlda` in the setup script and run
  `bash ~/tlda/scripts/claude-cloud-worker/setup.sh`.)*

- **Optional — launching new cloud agents from inside tlda (`cloud_launch`):**
  If they also want to spawn new cloud agents directly from tlda instead of
  starting each session manually in claude.ai, walk them through creating a
  Claude.ai **Routine** using that cloud environment, adding an API trigger,
  saving its fire token with
  `fly secrets set --app <your-app-name> TLDA_LAUNCH_TOKEN="<token>"`, adding
  the `launch:` block (`routineId` + `tokenEnv: TLDA_LAUNCH_TOKEN`) under
  `cloudMachines.claude-cloud` in `/data/config/server.yaml`, and restarting the
  Fly machine.

---

## Stage 4: Verify end to end

Do not call setup done until all four checks pass:

1. Start a fresh Claude Code on the web session in the new cloud environment.
2. Confirm the SessionStart hook brings up userspace Tailscale (`localhost:1055`)
   and the `tlda` MCP server connects (`login()` succeeds and the agent appears
   on the user's tlda roster).
3. Have the user send a short chat message to that agent from the tlda browser
   viewer.
4. Confirm the Fly server queues the notification into that cloud session and
   the agent fetches its inbox and replies in tlda.

Report back to the user:
- Their private tlda URL (`https://<TS_HOSTNAME>.<your-tailnet>.ts.net/`, or
  their chosen frontend host),
- The linked project name,
- Confirmation that a Claude cloud agent joined and answered a chat, and
- Any step that failed or was unclear in this guide.

---

## Later: if tlda stops answering

The user never needs to memorize commands — they can open Claude anytime and ask
it to check or restart their Fly server:

```bash
fly status --app <your-app-name>
fly logs --app <your-app-name> --no-tail
fly ssh console --app <your-app-name> -C "curl -fsS http://127.0.0.1:5176/api/health"
fly machine list --app <your-app-name>
fly machine restart <machine-id> --app <your-app-name>
```

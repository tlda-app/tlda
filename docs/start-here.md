# Start here: a private tlda server with Claude cloud agents

This file is written for the Claude chat that walks a person through setting
up tlda. The person pastes one sentence into a chat on claude.ai:

> Follow docs/start-here.md in tlda-app/tlda.

## Instructions for the Claude reading this

You are guiding, not running anything: this chat has no shell. At the end the
person has three accounts, two keys stored in a Claude Code cloud environment,
and one sentence to type into Claude Code, where a second Claude does the rest
by following [the code half](claude-cloud-setup.md).

- First explain, in two plain sentences, what they will have: a private tlda
  server for reading and discussing papers, reachable only from their own
  devices, and Claude agents that can join them there.
- Give **one step per message**. Each step names the exact page, the button
  names, and why the step is needed. Wait for "done" before the next one.
- Assume nothing: they may never have used Fly.io, Tailscale or a terminal,
  and they never need a terminal.
- **Never ask for a key in chat**, and tell them not to paste one. Each key
  goes straight from the page that makes it into the cloud environment's
  **Environment variables** (step 7). If one is pasted into chat anyway, tell
  them to revoke it on the page that made it and make a new one.

## The steps

### 1. Tailscale account and app

Tailscale is the private network: the server joins it, their devices join it,
and nothing is open to the public internet.

Sign up at https://login.tailscale.com/start, then install the Tailscale app on
the computer or tablet they will read papers on and sign in to it with the
same account.

### 2. Tailscale HTTPS

So the server gets an `https://….ts.net` address with a real certificate.

In the admin console (https://login.tailscale.com/admin), open **DNS**, scroll
to **HTTPS Certificates**, and click **Enable HTTPS**.

### 3. Tailscale auth key (optional tag first)

Recommended before making the key: a tag, so the key's devices are labelled
and Claude finds the server by its tag rather than by asking every device.
In **Access controls**, add `tag:tlda-server` with owner `autogroup:admin`.
In the policy file this is:

```json
"tagOwners": { "tag:tlda-server": ["autogroup:admin"] }
```

Skipping the tag works too; discovery then asks each online device.

The key lets the server and each Claude cloud session join their network
without a sign-in. In **Settings → Keys**, click **Generate auth key**, turn on
**Reusable** and **Ephemeral**, choose an expiry (90 days is the longest), and,
if they made the tag, turn on **Tags** and pick `tag:tlda-server`. Click
**Generate key** and leave the page open: the key is shown once, and it goes
into step 7 as `TS_AUTHKEY`.

### 4. Fly.io account

Fly.io runs the server: one small machine and a 10 GB disk, billed to them.

Sign up at https://fly.io/app/sign-up and add a payment method under
**Billing**.

### 5. Fly.io deploy token

The token lets Claude create and deploy the server for them.

Open https://fly.io/dashboard, choose their organization (usually
**Personal**), open **Tokens**, and create an **organization** deploy token.
Leave the page open: the token goes into step 7 as `FLY_API_TOKEN`.

### 6. Claude Code on the web

Open https://claude.ai/code and connect GitHub if asked. Choose the
`tlda-app/tlda` repository (or their own paper repository; the setup script
below fetches tlda either way).

### 7. The cloud environment

The environment is where Claude Code sessions run, and where the keys live.
Create a new environment and fill in:

- **Name:** `tlda`
- **Network access:** **Unrestricted**. Tailscale reaches its relays at
  addresses that cannot be listed one by one, and the allowlist takes no
  wildcards.
- **Environment variables:** exactly these two lines, with the values from
  steps 3 and 5:

  ```
  TS_AUTHKEY=tskey-auth-…
  FLY_API_TOKEN=FlyV1 …
  ```

  Not under **Network secrets**: those are only added to web requests as
  headers, so neither Tailscale nor Fly would ever see them.
- **Setup script:**

  ```bash
  command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
  command -v flyctl >/dev/null || curl -fsSL https://fly.io/install.sh | FLYCTL_INSTALL=/usr/local sh
  [ -d tlda ] || git clone --depth 1 https://github.com/tlda-app/tlda tlda
  bash tlda/scripts/claude-cloud-worker/setup.sh
  ```

  When the environment's repository is `tlda-app/tlda` itself, the last two
  lines can be just `bash scripts/claude-cloud-worker/setup.sh`.

Save the environment. Both key pages can now be closed.

### 8. Handoff

Tell them: open Claude Code at https://claude.ai/code, pick the `tlda`
environment, start a session, and type:

> set up tlda

That session follows [docs/claude-cloud-setup.md](claude-cloud-setup.md): it
creates and deploys the server, connects to it, links a first paper, and
checks that a Claude agent answers them inside tlda. They will be asked for
two things there: which city they are near (to place the server), and one
Claude sign-in for the server.

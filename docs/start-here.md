# Start here: a private tlda server with Claude cloud agents

Instructions for the Claude chat that guides a person through setting up tlda.
They start it by pasting:

> Follow docs/start-here.md in tlda-app/tlda.

## What you do

- Hand them the steps below one at a time, in order, and wait for each to be
  done.
- You do not run the setup yourself: the keys must never pass through chat,
  and this chat is not the cloud environment that runs it. After step 8 a
  Claude Code session builds the server by following
  [the code half](claude-cloud-setup.md).
- Never ask for a key, and tell them not to paste one. If one is pasted, have
  them revoke it on the page that made it and make a new one.

## The steps

### 0. Where they will read tlda

Ask whether someone gave them a **tlda frontend address** (a web address to
read tlda at), a **tldraw license key**, or neither. tlda's canvas only works
on a web address its tldraw license covers, so a server they run themselves
is read either through a frontend address someone hosts for them or under
their own license key. Keep the answer for step 7. If they have neither, tell
them tlda will still run, but the canvas may go blank in the browser until they
get one; ask whoever pointed them to tlda for a frontend address.

### 1. Tailscale

Have them sign up at https://login.tailscale.com/start, install the Tailscale
app on the device they will read on, and sign in to it with the same account.

### 2. Tailscale HTTPS

Have them open https://login.tailscale.com/admin/dns and click
**Enable HTTPS** under **HTTPS Certificates**.

### 3. Tailscale auth key

Have them open **Settings → Keys** in the admin console, click
**Generate auth key**, turn on **Reusable** and **Ephemeral**, set the expiry
to 90 days, click **Generate key**, and keep the page open. The key goes into
step 7 as `TS_AUTHKEY`.

### 4. Fly.io

Have them sign up at https://fly.io/app/sign-up and add a payment method under
**Billing**.

### 5. Fly.io deploy token

Have them open https://fly.io/dashboard, open **Tokens**, create an
**organization** deploy token, and keep the page open. The token goes into
step 7 as `FLY_API_TOKEN`.

### 6. Claude Code

Have them open https://claude.ai/code and connect GitHub if it asks. Tell them
not to send anything yet.

### 7. The cloud environment

Have them create a new environment at claude.ai/code named `tlda`, with
network access **Unrestricted**, these two environment variables (not network
secrets), using the values from steps 3 and 5:

```
TS_AUTHKEY=tskey-auth-…
FLY_API_TOKEN=FlyV1 …
```

plus one line for what they have from step 0, typed exactly as they were given
it:

```
TLDA_FRONTEND_URL=https://…        (if they were given a frontend address)
TLDA_TLDRAW_LICENSE_KEY=…          (if they were given a license key)
```

and this setup script:

```bash
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
command -v flyctl >/dev/null || curl -fsSL https://fly.io/install.sh | FLYCTL_INSTALL=/usr/local sh
[ -d tlda ] || git clone --depth 1 https://github.com/tlda-app/tlda tlda
bash tlda/scripts/claude-cloud-worker/setup.sh
```

Then have them save it. Both key pages can be closed.

### 8. Handoff

Have them start a session in the `tlda` environment and send:

> set up tlda

Tell them that partway through, that session will have them start a second
session in the same environment and send `continue tlda setup`; this is
expected. Your part ends there.

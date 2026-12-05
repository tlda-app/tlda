# Claude cloud worker integration

The adapter supports two explicit dispatch modes. The `cli` mode is wired into
the notification router through a `hostedEvents` binding (see
[Configuration](#configuration)); `routine` is not wired, and its executor
remains injected. Tests use a real isolated fleet store and server with a
stand-in CLI; they do not establish collaborator account access or cloud
execution.

- `cli`: queue a follow-up in a configured existing conversation with the
  [official CLI](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli).
  The executor receives a configured isolated account context, argument array
  and stdin. It must use that account's authorized login without shell
  interpolation or inheriting another collaborator's credentials. Successful
  output proves queue acceptance; replies return through TLDA tools.
- `routine`: call the documented
  [routine fire API](https://platform.claude.com/docs/en/api/claude-code/routines-fire)
  with a configured routine and secret reference. It creates a fresh session,
  using the owner's Claude Code subscription. It does not resume the previous
  conversation. The provider has no idempotency key.

Each collaborator has a distinct canonical fleet identity and account context
or routine/token reference. The notification caller supplies the recipient and
canonical event ID after ordinary notification-policy selection. Message text
cannot select a provider, account, endpoint or session.

## Add an account

Account setup happens once per Claude account, before its sessions join. Each
account needs two separate credentials: a server-host CLI login to send follow-ups
to existing sessions, and a per-routine fire token to start new ones. A fire token
cannot read or continue sessions. See the provider's
[follow-up command](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli)
and [routine token scope](https://platform.claude.com/docs/en/api/claude-code/routines-fire).

1. Choose a new absolute account configuration directory on the server host;
   preserve the first account's directory and login. The role apply below checks
   the new directory using the same isolated environment as cloud follow-ups,
   without inherited OAuth tokens, API keys or session identity. Its dry run
   reports when native account authorization is missing. An inference token or
   routine-fire token does not replace that login.

   Run the actual apply from the account owner's interactive session with
   `--authorize-cloud-account` naming the new machine. That explicit selection
   allows the provider's `claude auth login --claudeai` in its isolated directory.
   A directory already created by status/preparation is allowed when it contains
   no previous account profile or credentials. Aliases of existing account roots
   and symlinked account files are refused. Existing authenticated directories
   are reused without login; unauthenticated prior account state is never
   silently replaced, including partial credentials left by a canceled login.
   Select the intended account and workspace in the browser flow. The apply
   confirms native login, configuration directory and organization before any
   role settings or processes change. Canceled or incomplete authorization stops
   there. The native login remains in its isolated directory if a later role
   configuration transition fails; that transition does not revoke the account's
   authorization. Existing-session access still needs the check in step 5.

2. In that account's cloud environment, configure `TLDA_FLEET_SERVER` as the
   server's tailnet origin, `TLDA_CLOUD_MACHINE=claude-cloud-team` and optionally
   `TLDA_CLOUD_ENV=cloud`. Install the ordinary worker setup below. The machine
   name must match this account's server declaration, including when an
   environment was copied from another account. Keep the environment's tailnet
   access available on session startup/resume.

3. Create the launch routine in that account, using that environment. Add its
   API trigger and put its bearer token in a private file. Do not put the token
   in YAML, chat, command arguments or a repository. Add one machine to the
   deployment-owned testing `server.yaml`, preserving the existing machines:

   ```yaml
   cloudMachines:
     # Keep all existing account entries here.
     claude-cloud-team:
       provider: claude
       accountContext: /srv/claude/team
       launch:
         routineId: trig_EXAMPLE
         tokenEnv: TLDA_LAUNCH_TOKEN_TEAM
   ```

   Each added account uses a distinct configuration directory, routine and token
   variable. On the installed Mac role, a new account and its launch are added
   together through `tlda config apply`; this preserves all existing settings
   and uses the ordinary secret installation and rollback.

4. From the role's canonical checkout, pass the token through the apply process's
   environment. Read it directly from its private file without displaying it:

   ```sh
   read -r TLDA_LAUNCH_TOKEN_TEAM < /private/path/team-routine-token
   export TLDA_LAUNCH_TOKEN_TEAM
   tlda config apply --env testing --only imac-role --from /private/path/reviewed-server.yaml --authorize-cloud-account claude-cloud-team --dry-run
   tlda config apply --env testing --only imac-role --from /private/path/reviewed-server.yaml --authorize-cloud-account claude-cloud-team
   unset TLDA_LAUNCH_TOKEN_TEAM
   ```

   Use the role's normal operator environment for its other existing credentials.
   The apply installs only the named token under `config/secrets`, mode 600 in a
   mode-700 directory, and gives it to the testing server alone. It restarts and
   verifies the role under the normal teaching guard. A dry run installs nothing.

5. Use `cloud_launch` for the new machine and check that the resulting session
   joins under the returned identity and the intended machine. Send an ordinary
   chat, observe the notice in that same session, and confirm its inbox fetch and
   reply. Repeat after its turn ends. Verify the original account still receives
   its own chat. A `queued` provider response alone proves no assistant turn or
   receipt. A read through `thread()` alone proves no notification.

For an already joined session that selected the wrong account machine, stop and
establish its actual owner before changing anything. Rejoin cannot move a row
between machines; do not replace its identity, rotate credentials, or point the
first account's machine at the second account. An operator can use the fleet
WebSocket operation `cloud-reassociate` with `agent_id`, `session_id`,
`from_machine` and `to_machine`. It defaults to a read-only ownership check;
`apply: true` repeats the check and changes the association and route together.
The server reads only the two configured native account contexts. The target
must return HTTP 200 for that exact session, while the current account must
return HTTP 404. Authentication failures, ambiguous access, another session,
or a changed association/route refuse without a write. No message is sent by
this operation. Identity, session, mail, tasks and subscriptions are preserved.
Subsequent cloud logins retain the corrected account rather than restoring an
older client's machine setting; ordinary join claims still cannot move rows.
For an already finished join whose worker still names the previous machine,
identity lookup repeats the native ownership check against the recorded owner
and the requested machine. Only exact-session 200 and requested-account 404
allow returning that same existing identity. The recorded row is rechecked
without changing its association or route; an unfinished reservation or a claim under
another machine still refuses. This lets retained workers reconnect without
manual per-session setup or changing the provider conversation.

A CLI refusal is recorded in the
event's `hosted_dispatch`; missing broker consumers do not explain a cloud CLI
refusal, because this route queues a session turn instead of publishing a broker
notification.

## Joining as an ordinary agent over the tailnet

A Claude cloud session on the tailnet can join the fleet the way a local agent
does, with no per-session binding, token or server restart. The tailnet is the
boundary, as it is for local agents.

The deployment names each Claude account once, in `server.yaml`:

```yaml
cloudMachines:
  claude-cloud-example:
    provider: claude
    accountContext: /path/to/claude-config-for-that-account
    # Optional: the daemon (machine:env) holding the app surface its sessions
    # install at start; see install-app-surface.sh below.
    appSurfaceDaemon: example-box:testing
```

The cloud environment sets `TLDA_FLEET_SERVER` (the server's tailnet origin) and
`TLDA_CLOUD_MACHINE: claude-cloud-example`, and runs
`scripts/claude-cloud-worker/setup.sh` as before. Optional `TLDA_CLOUD_ENV`
names the route's environment (default `cloud`).

On startup `scripts/claude-cloud-worker/join.mjs`:

1. asks the server for this session's identity (`cloud-identity`, with its
   machine): the row that recorded this session, else an id derived from the
   session id, so every join of one session lands on one row;
2. until the row's reservation has finished (mint-shell's
   `mintSubscriptionsWrittenAt`), reserves it with the ordinary `mint-shell`
   (kind `claude`, `metadata.cloud_session_id` and `metadata.cloud_machine`);
   later joins skip this, so subscriptions stay as the agent left them, and a
   first join interrupted after its claim is completed by the next start;
3. sets `FLEET_ID` and `FLEET_DAEMON_KEY=claude-cloud-example:cloud` and loads
   the ordinary `mcp-server`, whose login sets the agent's daemon route;
4. records the fleet id the server gave in `~/.config/tlda-cloud/identity.json`.

A later start of the same session and machine reads that record and asks the
server (`cloud-identity`) to confirm it before loading the MCP server, which
reads `FLEET_ID` at load and logs in on its channel at once. Claude Code allows a
stdio server 30 seconds and does not retry, so the confirmation has an 18-second
budget; the rest is left for node startup, the import and the handshake.

- The server confirms (about 0.65s when reachable): the launcher serves as the
  recorded id. Nothing acts as that id before the server agrees.
- The server answers anything else (another id, a row not joined, or a refusal
  such as a retired row): the launcher removes the record and exits, naming
  what the server said, and the next start takes the full join. A retired agent
  does not keep serving.
- The server does not answer, within the budget or at all (the tailnet still
  coming up, or a request that was never acknowledged): the launcher serves as
  the recorded id and keeps confirming, every 10 seconds after an unanswered
  attempt, until the server confirms or answers definitely, exiting as above on
  a definite answer. Only in this case does the worker act, by its channel
  login, before the server has agreed.

The id is recorded rather than derived from the session id because a row
migrated from a hosted binding keeps its own id.

The server refuses an unconfigured machine, a rejoin under a different machine
than the row recorded, a derived id on a row that did not join from that
session, a session recorded on more than one row, and a retired row. The first
claim of a derived id is serialized, so two sessions whose ids collide cannot
both take it.

A chat to the agent queues one notice into its session under the account's
context, as for a hosted Claude binding, and the receipt reports `queued`. The
in-session MCP channel is not tried first: a socket can be open while the
session sits between turns. A cloud route whose row carries no session, or whose
route names a machine other than the one it joined under, fails with that
reason.

To start a new worker from tlda instead of from claude.ai, a logged-in agent
calls the `cloud_launch` MCP tool with `machine`, `name` and `prompt`. The
request travels on that agent's own logged-in fleet socket; the server refuses a
connection that has not logged in as a fleet agent or person (a shell
reservation, or a `register` that attaches a person's presence, is not a login)
and records the caller as `metadata.launched_by`. A person's login is by name:
it identifies a fleet person, and authenticates no account beyond the tailnet.

A launch fires the cloud machine's launch routine through the documented
[routine fire API](https://platform.claude.com/docs/en/api/claude-code/routines-fire),
with the prompt as the fire's `text`. The routine is created once in claude.ai with
a new session per fire, in a cloud environment that sets `TLDA_FLEET_SERVER` and
`TLDA_CLOUD_MACHINE` and runs `setup.sh`; its per-routine fire token can start
that routine and nothing else. The deployment names both:

```yaml
cloudMachines:
  claude-cloud-example:
    provider: claude
    accountContext: /path/to/claude-config-for-that-account
    launch:
      routineId: trig_…              # from the routine's API trigger
      tokenEnv: TLDA_LAUNCH_TOKEN    # server environment variable holding its fire token
```

`tokenEnv` must be `TLDA_LAUNCH_TOKEN` or `TLDA_LAUNCH_TOKEN_<NAME>`. On a role
host managed by the role config apply, the apply takes the token from its own
environment and writes it to `config/secrets/<tokenEnv>` (mode 600, directory
mode 700, read back, restored with the configuration on rollback), and the role
launcher exports it to the testing server alone, never on a command line and
never to the build executor or other role processes.

The fire answers with the new session's id at once; the server claims the agent
that session will join as, under `<name>`, and the tool returns the agent id and
the session URL. The session joins as above when it starts. A machine without
`launch` refuses launches.

A launch is one attempt and is never retried. Its failures are categorized, and
none carries the provider's message text or the prompt:

- `refused`: nothing was started (unconfigured machine or launch routine, a
  name held or being launched, no logged-in caller, a missing fire token, or a
  documented 400/401/403/404/429 answer from the fire API);
- `unknown-outcome`: the fire API or the connection gave no usable answer (a
  timeout, a 5xx, or a 200 without a session id), or any answer other than a
  clean success named a session; that session and the agent it would join as
  are included and nothing is claimed. A session may exist, and the fire API
  has no idempotency key, so nothing is retried;
- `registration-incomplete`: a session was created, with its URL and agent id,
  but its claim or name failed.

The server log records the HTTP status and the API's error type (one of the
documented types, else `unknown_error`), not the message or the prompt. A
400 also carries the documented cause its message likely names (`likely cause:`
`routine_paused`, `unsupported_version`, `text_too_long`, else `other`), an
inference from wording; the message text itself is never reported.

Workers that were configured as `hostedEvents` bindings move once, when
`cloudMachines` is added:

```sh
node scripts/claude-cloud-worker/migrate-hosted-bindings.mjs          # plan
node scripts/claude-cloud-worker/migrate-hosted-bindings.mjs --apply  # record
```

run with the server's `TLDA_CONFIG_DIR` and `TLDA_ENV`, and `TLDA_FLEET_DB`
naming the server's existing database (required; the plan opens it read-only).
It records each Claude binding's session and matching machine on the binding's
existing agent row, so the session rejoins under the identity it has, and
refuses a row that already records a different session or machine. Then
remove those bindings from `server.yaml` and set `TLDA_CLOUD_MACHINE` in their
environment. To roll back, restore the bindings: a binding's hosted route is
chosen before a cloud route, so the recorded session and machine are inert
while it exists. `/mcp/hosted` remains the transport for hosted connections that
are not on the tailnet, such as ChatGPT conversations.

### Working in a cloud session

Measured in a launched session on 2026-11-11 (4 cores, 16 GB, about 29 GB
free disk per session):

- **Reaching tailnet hosts.** The worker's tailnet runs in userspace and
  serves `localhost:1055` as both a SOCKS5 and an HTTP proxy. Its HTTP
  `CONNECT` answers 502 for HTTPS, so `HTTPS_PROXY=http://localhost:1055 curl …`
  fails; use SOCKS: `curl --socks5-hostname localhost:1055 https://<server>/…`.
  The tlda MCP server and Chromium both connect through it.
- **Headless browser.** The cloud image ships its own Playwright browsers in
  `/opt/pw-browsers`, which need not match the build the repository's Playwright
  version expects, so launching without a path fails with "Executable doesn't
  exist". Launch with `executablePath: '/opt/pw-browsers/chromium'`, the
  `--no-sandbox` argument and `proxy: { server: 'socks5://localhost:1055' }`.
- **Setup changes reach sessions late.** The environment's setup script, and so
  `setup.sh`, runs only when the environment's cache is rebuilt: when its setup
  script or allowed hosts change, or after about seven days
  ([environment caching](https://code.claude.com/docs/en/cloud-environments#environment-caching)).
  The tlda checkout the setup script cloned is part of that cache, so the
  SessionStart hook first brings it to origin's main
  (`scripts/claude-cloud-worker/update-checkout.sh`, which also reinstalls the
  npm dependencies when `package-lock.json` changed) and then runs the updated
  hook. Its status line says what it ran; a failed fetch keeps the cached
  revision and says so. The tlda MCP server may start before that update
  finishes, so in the session where an update lands it can run the previous
  revision until the next session. What `setup.sh` itself installs, the hook
  wrapper included, and `toolchain.sh`'s packages change only when the cache
  is rebuilt: edit the environment's setup script in claude.ai, or wait for
  the cache to expire.

## Configuration

This section describes the binding route that existing hosted workers still
use until they migrate. A new worker joins as above and needs none of it.

A Claude cloud worker is an ordinary `hostedEvents` binding in deployment-owned
`server.yaml` with a `claudeCloud` route. Its `hostedThreadId` is the cloud
session id, which the session's bridge also derives from its own environment:

```yaml
hostedEvents:
  namespace: example-deployment
  callbackOrigins: []
  bindings:
    - recipientId: fleet:example-cloud-worker
      hostedThreadId: session_EXAMPLE
      tokenEnv: TLDA_HOSTED_EXAMPLE_TOKEN
      claudeCloud:
        mode: cli
        accountContext: /path/to/claude-config-for-the-session-owner
```

`accountContext` is a Claude Code configuration directory (`CLAUDE_CONFIG_DIR`)
on the server host, logged in with `claude auth login` as the session's owner.
One owner may use that same directory and token variable for several explicitly
bound sessions. Different owners and non-Claude bindings cannot share tokens.
The bridge sends its own session in `X-Tlda-Hosted-Thread`; the server selects
the binding by token and session. A shared token without a session, or with an
unknown session, is refused. The bridge discovers the recipient from that
verified session and pins it for subsequent calls, so an inherited recipient
does not select another seat. The server runs `claude` from its `PATH` with that
directory and only `PATH`, `HOME`, locale, temporary-directory, proxy and
certificate variables: a server started from a Claude session would otherwise
hand that session's identity to the CLI. Whether a separate configuration
directory isolates the login on macOS, where Claude Code may keep credentials
in the Keychain, is unverified.

Such a binding needs no webhook subscription. When the notification policy
selects it, the server dispatches one notice for the newest unread event of
the wake; the session fetches its whole inbox.
The notice is one marked line, for example
`📬 book-worker ← editor · #123. Check inbox().`, so it reads as the app
speaking rather than as the session's owner (see
`shared/terminal-system-markers.mjs`). Names come from canonical agent records,
with IDs as fallbacks; no message text is included. The dispatch UUID remains
in canonical metadata. Mail to it is otherwise handled
exactly as for any hosted recipient.

## Durable state

Before provider I/O, `claimHostedDispatch` atomically records the recipient's
claim in the existing canonical event metadata. Repeated notifications replay
that record. Claims survive restarts and transport-operation cache pruning.
A crash after claiming, a malformed success response, or a transport failure
leaves acceptance uncertain; the adapter does not automatically send again.
A changed configured route cannot silently re-fire the old event. Reconcile
uncertain sends with the account's session record before authorizing another
canonical dispatch.

An accepted provider response records its session link and `queued` or
`started` state. Neither marks mail read, claims that the assistant executed,
or closes a task. A routine rate refusal records its supplied retry window;
it does not schedule an automatic retry.

The executing assistant's `checkpointHostedTask` checks the current task owner,
the event's task ID and its accepted dispatch claim. It claims the task for that
run, stores bounded checkpoints/results in existing task metadata and records
the transition in existing task history atomically. An unfinished run prevents
another run taking that task. Results remain on the open task until the normal
review/completion route closes it. Canonical reply request IDs provide reply
deduplication independently of provider dispatch.

## Private runtime setup

Keep TLDA private. In an Anthropic-hosted runtime, install tools in the cached
setup, but establish networking on session startup/resume: the
[environment cache](https://code.claude.com/docs/en/cloud-environments)
preserves files rather than background processes. Do not cache an enrolled
tailnet node into a reusable image. Kernel TUN privileges and Tailscale control
connectivity through the outbound proxy require an actual environment check.
[Userspace Tailscale](https://tailscale.com/docs/concepts/userspace-networking)
is a candidate when TUN is unavailable; its runtime client must explicitly use
the local proxy.

Use runtime MCP configuration for the private path. Claude.ai connector traffic
uses Anthropic's separate infrastructure and does not inherit the VM's tailnet
connection. These pieces give a session the tlda tools over the tailnet:

- `scripts/hosted-mcp-bridge.mjs`, a stdio MCP bridge. Claude Code's
  `initialize` handshake is answered locally, and `tools/list` and `tools/call`
  go to `/mcp/hosted` under one binding, confirmed with `hosted_binding` before
  every tool call. It reads `TLDA_FLEET_SERVER` and `TLDA_HOSTED_TOKEN`
  from its environment. In a cloud session its thread is
  that session's own id
  (`CLAUDE_CODE_REMOTE_SESSION_ID`, as `session_…`). A token used from a
  session the server did not bind is refused before any tool runs. Outside a
  Claude cloud session, explicit `TLDA_HOSTED_THREAD_ID` and
  `TLDA_HOSTED_RECIPIENT` retain their existing binding checks.
- `scripts/claude-cloud-worker/tailnet-hook.sh`, a SessionStart hook. It starts
  userspace `tailscaled` with in-memory state and a proxy on `localhost:1055`,
  joins with `TS_AUTHKEY`, and prints one status line with the server's health
  into the session. It does nothing unless `CLAUDE_CODE_REMOTE` and
  `TS_AUTHKEY` are set. In-memory state makes every start a new node, so the
  key must be reusable and should be ephemeral.
- `scripts/claude-cloud-worker/find-server.mjs`, used by the hook and by
  `join.mjs`. `TLDA_FLEET_SERVER`, when set, is the server. Otherwise the server
  is the one online peer whose `/api/health` answers `ok:true`, so the
  environment can be set up before the server exists and does not depend on
  the name Tailscale gave it; two that answer is a refusal naming both. A
  failure lists the peers it saw and each health answer.
- `scripts/claude-cloud-worker/install-app-surface.sh`, run by the hook once the
  tailnet is up. It fetches the app lane's generated Claude surface (a
  `.tar.gz` of `CLAUDE.md` and `skills/`) from `GET /mcp/hosted/app-surface`
  with the session's `TLDA_HOSTED_TOKEN`, checks it against the `X-Tlda-Sha256`
  the server sends, and installs it as `~/.claude/CLAUDE.md` and
  `~/.claude/skills/<name>/`. A skill the previous install placed that the new
  bundle no longer has is removed (its names are kept in
  `~/.claude/.app-surface-skills`); skills it never placed are left alone. The
  bundle must hold `CLAUDE.md` at its root and nothing but `.md` files. The install is all or nothing: every item is staged
  and checked against the bundle, then swapped in, and any failure puts back
  what was there. It prints one status line naming the source and sha256, then
  the CLAUDE.md text. A failed fetch or install says what failed and changes
  nothing. It runs on every start, never in the cached
  setup, because the surface is regenerated many times a day. The server
  answers only a bearer bound to a Claude cloud session. It asks the daemon
  named by that session's cloud machine (`appSurfaceDaemon` below), which reads
  `~/.tlda/configs-team/app/claude-surface.tar.gz` on its own machine.
- `scripts/claude-cloud-worker/setup.sh`, run from the environment's setup
  script. It installs the hooks into user settings and registers
  `scripts/claude-cloud-worker/join.mjs` as the `tlda` MCP server at both user
  and local scope (`--scope user` and `--scope local`), pointed at the tailnet
  proxy rather than the sandbox's egress proxy. It writes no secret; `join.mjs`
  inherits `TLDA_CLOUD_MACHINE` and the tailnet/server variables from the
  environment's secrets.
- `scripts/claude-cloud-worker/toolchain.sh`, run by `setup.sh` before its npm
  step, installs the document toolchain so a worker builds what the server
  image builds. The lists follow `Dockerfile.live`, with the Ubuntu 24.04
  package names the cloud containers use:
  - **TeX** for pdfLaTeX: the image's TeX Live collections without XeTeX, plus
    `texlive-publishers` for journal classes, with `latexmk`, `dvisvgm`,
    `latexdiff`, `biber`, `lmodern`, Ghostscript and poppler-utils;
  - **Quarto** at the version `Dockerfile.live` pins in `ARG QUARTO_VERSION`,
    read from that file so the pin has one home;
  - **R** from CRAN's Ubuntu repository (the series course `renv.lock` files
    record), its compiled-package system libraries, and the image's classroom
    packages as Posit Package Manager binaries for noble, with the same site
    profile the image writes for renv;
  - **elan** with no default toolchain, its proxies linked into
    `/usr/local/bin`; each Lean project fetches the version its
    `lean-toolchain` names.

  Each step reports what it installed and skips what is present, so a rerun
  changes nothing; a failed download stops it, naming the URL and curl's exit
  code. `--dry-run` prints the commands instead of running them.
- `scripts/claude-cloud-worker/turn-hook.mjs`, registered by setup at user scope
  for `UserPromptSubmit` and `Stop`. Each hook makes one authenticated
  `report_turn` call through the tailnet proxy. Missing worker secrets are a
  no-op. The hook sends only the phase, bound cloud thread and documented
  Claude [`prompt_id`](https://code.claude.com/docs/en/hooks#common-input-fields);
  it never sends the prompt or transcript. Missing
  `prompt_id`, a refused call or an unconfirmed binding produces a bounded
  diagnostic, not a successful liveness claim, and never blocks the turn.

The server accepts turn reports only for a configured Claude cloud binding and
its exact session. The bearer credential determines the recipient; reports
cannot name another agent or grant themselves read/chat access. Start records
positive evidence in the existing runtime-status store, with an expiry 30
minutes after the latest start. A matching Stop ends it sooner; a delayed Stop
for an older prompt cannot end a newer turn. Expiry records hibernation through
the same runtime projection/history. Local daemon evidence is unchanged. These
reports affect roster truth only: dispatch acceptance, inbox reads and replies
do not imply liveness or change wake/delivery policy. Hook installation alone
does not prove actual start/end reporting; verify it on the hosted session
after the reviewed source and user settings are installed.

Claude Code does not document whether stdio MCP servers start before or after
SessionStart hooks, and it does not retry a stdio server that fails to start.
The bridge therefore waits up to 25 seconds for an unreachable server during
the handshake; any answer from the server, including a refusal, is final. After
that, `/mcp` reconnects it. A connected bridge proves the binding; it does not
prove the session is woken for new mail.
A successful shell request does not prove MCP connectivity. A documented
alternative is a
[self-hosted runner](https://code.claude.com/docs/en/self-hosted-environments)
on an existing tailnet host, with organization approval and per-owner runtime
state. No public ingress is required for that design.

## Activation checklist

For ordinary cloud-machine accounts, use [Add an account](#add-an-account).
The following checklist is for legacy per-session hosted bindings.
Steps 1–6 are operator setup for one worker in `cli` mode; step 7 is the live
acceptance test. Obtain explicit authorization for the server-held login, the
token and the tailnet enrollment before starting.

1. **Server-host login.** On the machine running the tlda server, as the user
   it runs as, give the worker's owner a separate Claude configuration:

   ```sh
   mkdir -p ~/.claude-accounts/<worker>
   CLAUDE_CONFIG_DIR=~/.claude-accounts/<worker> claude auth login
   CLAUDE_CONFIG_DIR=~/.claude-accounts/<worker> claude auth status  # loggedIn, that configDirectory
   claude auth status                                                # the host's own login, unchanged
   ```

   Claude Code keys a claude.ai login (and, on macOS, its Keychain entry) to the
   configuration directory. Claude Console sign-ins without an API key are
   stored outside it and are not separated. If the server runs where the
   Keychain is locked, Claude Code falls back to a credentials file in the same
   directory. Prove the send from the server's own launch context:

   ```sh
   echo "tlda setup probe" | CLAUDE_CONFIG_DIR=~/.claude-accounts/<worker> \
     claude -p --cloud <session id> --output-format json   # {"ok":true,…}
   ```

   The probe appears in the worker session as a message.
2. **Identity.** The worker's existing agent row; a binding is not used for a
   new worker, which joins under its session (see above).
3. **Token.** Generate at least 32 random bytes (`openssl rand -hex 32`) and give
   the server process the value under the binding's `tokenEnv`, through the
   deployment's secret mechanism.
4. **Binding.** Add the printed binding to `server.yaml` under
   `hostedEvents.bindings`, with `tokenEnv` and `accountContext` (the absolute
   path from step 1) filled in. Deploy this source and restart the server;
   `claude` must be on its `PATH`. A misconfigured binding stops startup with
   the field at fault.
5. **Cloud environment.** In the worker session's environment, set the secrets
   `TS_AUTHKEY` (reusable, preferably ephemeral), optionally `TLDA_FLEET_SERVER`
   (the server's HTTPS tailnet origin; unset, it is found on the tailnet), and
   `TLDA_CLOUD_MACHINE` (the configured cloud machine name; default
   `claude-cloud`), and add `bash scripts/claude-cloud-worker/setup.sh` to
   its setup script. `setup.sh` registers `scripts/claude-cloud-worker/join.mjs`
   (which requires `TLDA_CLOUD_MACHINE`); legacy `TLDA_HOSTED_RECIPIENT` /
   `TLDA_HOSTED_TOKEN` bindings are no longer wired by `setup.sh` and should be
   migrated with `scripts/claude-cloud-worker/migrate-hosted-bindings.mjs`.
   Whether changed secrets reach an already-running session is not documented; a
   session started after the change receives them.
6. **Connection.** In the worker session, the SessionStart hook's status line
   reports the tailnet and the server's health, and `/mcp` lists `tlda` as
   connected. The first connection claims the minted shell. Check a wrong
   `TLDA_HOSTED_TOKEN` as a refusal control.
7. **Live acceptance.** Send the worker a message. It receives a turn holding
   the notice, fetches with `inbox`, answers with `reply` and acknowledges with
   `ack_inbox`. Let that turn end, then send a second message: it must start a
   new turn in the same conversation. The event metadata's `hosted_dispatch`
   shows `queued` for each, and the sender receives both replies. Repeat after
   the session has idled long enough for its VM to be reclaimed.

Until step 7 has been run, automatic continuation, the server-host login and
recovery after VM replacement remain unverified. Routine mode is not wired.

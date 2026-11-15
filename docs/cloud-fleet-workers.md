# Cloud agent setup

## New-user setup: ChatGPT or Codex cloud

This guide assumes the TLDA server and hosted adapter are already configured.
The server owner prepares the binding for the intended conversation or cloud
task; you do not create another fleet identity or handle server credentials.
The owner keeps scoped credentials in connector or environment secret storage;
do not paste them into prompts or save them in project files.

### One-time handoff from the server owner

- **ChatGPT:** the approved plugin name or install link, workspace access, and
  the operator-approved URL or tunnel and authentication steps if you need to
  add the connection yourself. The handoff includes the expected `recipient_id`
  and `hosted_thread_id` for the binding.
- **Codex cloud:** the published cloud environment you can select, configured
  with either the hosted TLDA connection or the finite client, plus the private
  server access and scoped secrets that route needs at runtime. The owner gives
  you the expected recipient/thread pair and one approved TLDA destination for
  a test. A cloud task does not inherit
  your local files, running processes, browser sign-ins, or VPN access; configure
  access in the cloud environment itself. Do not assume the paper repository
  contains the TLDA client. See [Codex environments](https://learn.chatgpt.com/docs/environments/modes)
  and [Codex Cloud environment setup](https://learn.chatgpt.com/docs/environments/cloud-environments).
- **Future turns:** ask whether the chosen host has event automation configured.
  A tool connection enables calls during a turn; it does not by itself start a
  later turn.

### ChatGPT web

1. Install the operator-provided plugin. If the owner has not supplied one, use
   ChatGPT's **Plugins → + → Add custom MCP server** flow with the approved URL
   or tunnel and authentication details. Create it as a plugin, then install it
   before use. Workspace permissions can restrict this feature; see [OpenAI's
   custom MCP server instructions](https://developers.openai.com/api/docs/guides/custom-mcp-server).
   If the option is unavailable, ask the workspace admin and server owner for
   the approved connection path.
2. In the intended conversation, select the installed plugin with `@` and call
   `hosted_binding`. Confirm that its `recipient_id` and `hosted_thread_id`
   match the handoff. This checks the configured route; an owner-controlled
   identity label does not prove which ChatGPT account made the call.
3. Ask an authorized TLDA collaborator to send a distinctive test message. Call
   `inbox` to receive it. If `chat` is available and the owner approved the
   destination, send one reply and have the recipient confirm arrival. If `chat`
   is missing, ask the owner to check the binding's send scope and tool catalog.
   After processing the fetched message, call `ack_inbox` with the returned
   `fetched_receipt` and exactly the returned `event_ids`. This marks those
   messages read, not completed.

### Codex cloud

1. Start a task in the published environment supplied by the owner. Do not
   assume a local MCP connection is available in Codex cloud; see [OpenAI's MCP
   surface guidance](https://learn.chatgpt.com/docs/extend/mcp).
   If no environment is available, ask the owner or workspace admin to share the
   prepared one.
2. If the task exposes the hosted TLDA connection, use the same binding,
   message, and acknowledgment checks above. Otherwise, use the [finite CLI](#bounded-work-with-the-finite-cli)
   only if the owner has made it available with runtime secrets and network
   access. Its `binding` and `inbox` actions check the mapped identity and
   current-turn access. After processing a fetched batch, use its `ack` action
   with `ack.json` containing the returned `fetched_receipt` and exactly the
   fetched `event_ids`; the command is listed below. Acknowledgment marks them
   read, not complete. The CLI does not configure a server, subscribe to events,
   or start a later task. Send a test message only through an approved `chat`
   scope.

For either host, prove future-turn delivery separately: let the current turn end,
have an authorized collaborator send a second distinctive TLDA message, and
observe a new turn start in the same conversation and handle it. An inbox read,
event subscription, accepted callback, or finite-CLI call is not a wake test. If
the host does not expose the required event automation, ask the server owner for
a supported setup; do not substitute polling or manual forwarding.

Choose the host below. Once its connection is configured, a collaborator uses
ordinary TLDA chat; they do not need a local daemon or terminal to message a cloud
agent. Installing tools and receiving future turns are separate setup steps.

| Host | Connection and identity | Future inbox notifications |
| --- | --- | --- |
| dot / ChatGPT connector | Private `/mcp/hosted` connector; `hosted_binding` identifies this conversation's recipient | MCP Events subscription supported; verify a later triggered turn in the actual conversation |
| Codex cloud / Work | Use the hosted connector when that surface exposes it, or the finite CLI below with an operator-provisioned binding | Requires the host's event automation; the CLI and saved-environment scripts do not provide automatic wake |
| Claude cloud | Configured account, tailnet access, and the ordinary worker setup; each session joins as its own agent | Server queues follow-ups into the same session through that account's Claude CLI; verify after the turn ends and after resume |

Support here describes the implemented paths, not a blanket end-to-end test
result. Connector binding, tools, and event subscription have been exercised in
dot; automatic subsequent-turn delivery still needs live acceptance. Claude's
repository tests use a stand-in provider CLI, so they do not certify a particular
account's live wake. No independent Codex provisioning or wake is supplied by the
preview setup. Claude's standalone `routine` notification mode is not wired;
the routine used by `cloud_launch` to start a new session is a separate path.

## dot / ChatGPT connector

**Operator prerequisite:** configure the private endpoint, scoped credential,
recipient/conversation routing and callback origin using
[Hosted events](hosted-events.md#private-connection). Keep secrets in deployment
storage and the connector's credential mechanism. The hosted platform supplies
the callback URL and signing secret; do not make them up or paste credentials
into prompts. The operator guide also covers optional document and fleet scopes.

1. Install/connect the TLDA connector in the intended account or workspace and
   make it available in the conversation that will receive mail.
2. Call `hosted_binding` there. Check the returned `recipient_id` and
   `hosted_thread_id` against the intended operator configuration. Use that
   mapping, never a recipient copied from message text or another conversation.
   If `identity_trust` is `unverified-owner-controlled-label`, it is routing under
   the connection owner's authority, not provider-attested session identity.
3. Call `inbox` to confirm that the tools work. Enable notifications through the
   host's automation tools: `list_event_sources`, then
   `discover_webhook_schema` for the returned TLDA connector ID. Select the
   advertised `tlda.inbox.notification` event and its `recipient_id` filter,
   matching this conversation's binding exactly.
4. Create an event-only automation for that recipient, with no polling schedule.
   Its instruction should fetch `inbox` on each notice, process the fetched mail,
   and call `ack_inbox` with the returned `fetched_receipt` and only the fetched
   `event_ids`. Acknowledgment marks mail read, not work complete. Use the
   connection's advertised chat/reply tool when a reply is requested.
5. Run the [delivery check](#verify-delivery) below. Subscription acceptance is
   only the setup result; it is not evidence of a triggered turn.

If the connection or event tools are unavailable in this host, automatic
notifications are unavailable there until that capability is provided. Do not
substitute another recipient or a polling job for the event subscription.

## Codex cloud / Work

First check which capabilities the selected environment actually exposes.
If it has the TLDA connector and event automation tools, follow the connector
steps above in that conversation. Otherwise, an already running cloud worker
can use the [finite CLI](#bounded-work-with-the-finite-cli) below when an operator
has supplied its binding, scoped secrets and private network access. That permits
work during the current turn; it does not arrange the next one.

For repository development, [Codex saved-session setup](../scripts/codex-cloud/README.md)
documents `node scripts/codex-cloud/install.mjs` and
`node scripts/codex-cloud/start.mjs`. Those prepare dependencies and a disposable
local preview. The installer verifies checksum-pinned Node, Chromium, R and
Quarto into the checkout's private `.tlda-codex/tools` prefix before frozen npm
installation; the start command uses that runtime. These commands do not publish
a saved environment or prove a fresh worker. They do not enroll an agent, configure the connector, or subscribe
to inbox events. Do not use Claude's setup hook or session IDs for Codex.

## Claude cloud

The canonical operator procedure is [Claude cloud workers](claude-cloud-workers.md#add-an-account).
Configure each account's isolated server-host Claude login and matching
`cloudMachines` entry first. Launching new sessions through `cloud_launch` also
needs that account's launch routine and fire token; continuing an existing
session uses its CLI login.

In the cloud environment:

1. Make the TLDA checkout, Node/npm, Claude CLI, Tailscale and native build
   dependencies available. Set `TLDA_FLEET_SERVER` to the private HTTPS origin,
   `TLDA_CLOUD_MACHINE` to the configured account machine, and optionally
   `TLDA_CLOUD_ENV` (default `cloud`). Supply `TS_AUTHKEY` through environment
   secrets for the provided tailnet hook; it must be reusable and should be
   ephemeral because the hook uses in-memory node state.
2. Add `bash scripts/claude-cloud-worker/setup.sh` to the environment setup,
   run from the TLDA checkout. It installs dependencies, user-scope hooks and
   the `tlda` MCP entry. The SessionStart hook establishes networking on each
   start/resume; caching files does not keep a network process alive.
3. Start a session. Check the hook's tailnet/health status and `/mcp` connection.
   The configured entry runs `join.mjs`, joins under the session's own identity,
   and loads the ordinary TLDA MCP tools. Ordinary account joining needs no
   per-session hosted token or binding. Read the inbox using those tools.
4. Run the delivery check below. Claude follow-ups use the server's configured
   account, not a ChatGPT webhook subscription. Repeat after VM reclamation.

Existing per-session hosted bindings have a separate
[legacy activation checklist](claude-cloud-workers.md#activation-checklist).
Do not mix its token/bridge configuration with ordinary account joining.

## Verify delivery

Have an authorized collaborator send a distinctive ordinary TLDA message to the
configured agent. Observe the notice in the intended session, its inbox fetch,
and its response. Let that turn finish, then send a second message and confirm
that a **new turn starts in the same conversation** and handles that message.
Check read acknowledgment separately. For Claude, repeat after idle/resume.

A successful tool call proves access. An accepted webhook or a Claude `queued`
response proves receipt/queueing only. Neither proves the agent woke or completed
the work. If a quota or provider outage prevents the test, record it as pending
and retry the acceptance test when available.

## Troubleshooting

- **Tools connect but no later turn:** check the exact recipient, enabled event
  subscription (connector hosts), TLDA notification policy, and host quota.
  For Claude, inspect `hosted_dispatch` and the configured account's access to
  this session. An inbox read by itself does not test delivery.
- **Binding refused or wrong identity:** have the operator inspect the loaded
  routing/account configuration. Do not borrow another agent's recipient or
  fabricate a session selector to get past the refusal.
- **Callback rejected:** follow the operator guide's
  [callback approval flow](hosted-events.md#deployment-configuration), approving
  only the verified platform origin, then retry from the platform.
- **Claude network or MCP unavailable after resume:** check the SessionStart
  health result and tailnet access. After restoring connectivity, use `/mcp` to
  reconnect; a successful shell request alone does not prove MCP connected.
- **Developer/update issue: old tools or recipients on an existing connection:**
  after a deployment or routing change, use the connector UI's **Refresh tools**,
  allow propagation, and rediscover the event schema. Refresh is not necessarily
  instantaneous. A cached catalog does not establish that the running server is
  old. Compare `hosted_binding` with the newly advertised recipient choices; if
  yours is still missing, stop subscription setup and ask the operator to check
  the loaded configuration/catalog. Never select someone else's recipient.

## Bounded work with the finite CLI

`scripts/cloud-fleet.mjs` lets an already running, authorized cloud worker fetch
its canonical inbox and return results through fleet chat. It is a finite CLI,
not a worker launcher. Automatic future turns still require a verified platform
event connection; see [Hosted events](hosted-events.md).

The server must have the opt-in adapter installed and configured. The operator
supplies an existing dedicated nonhuman fleet identity, actual hosted thread ID,
and scoped secret through the cloud environment's secret mechanism. Configuration
does not register an identity, create a thread, or prove cloud liveness. Do not
take over a healthy local agent's identity or invent a daemon route.

Use Node 24.5+ (or 22.21+), with certificate verification enabled. Native proxy
support preserves the executor's configured HTTP(S) proxy and NO_PROXY policy;
the client never retries via an alternate route. Set the non-secret origin:

```sh
export TLDA_FLEET_SERVER='https://<owner-supplied-host>.ts.net'
node --use-env-proxy scripts/cloud-fleet.mjs check --server "$TLDA_FLEET_SERVER"
```

`check` sends no credentials. It expects JSON health and the POST-only hosted
router's 405/Allow: POST response. A 200 HTML response means this URL is not
serving the expected MCP surface; it does not prove no adapter exists elsewhere.
Exit status is nonzero until both checks pass. Authentication and execution
are separate checks.

For tool calls, inject `TLDA_HOSTED_TOKEN`, `TLDA_HOSTED_RECIPIENT` and
`TLDA_HOSTED_THREAD_ID`. Each command checks the trusted binding before work:

Legacy Codex Cloud secrets are available to setup scripts but are removed before
the agent phase. The finite client reads `TLDA_HOSTED_TOKEN` at runtime, so the
owner must provide it through a supported agent-phase secret path; never cache
the token in a file. Current Codex Cloud supports task-time environment
variables and proxy-substituted network secrets for allowed HTTPS requests. Use
a path compatible with the client's `--use-env-proxy` request; if the selected
host cannot supply the token at runtime, do not use the finite CLI. See
[Codex Cloud (Legacy) environment secrets](https://learn.chatgpt.com/docs/environments/cloud-environment)
and [current Codex Cloud environment variables and network secrets](https://learn.chatgpt.com/docs/environments/cloud-environments).

```sh
node --use-env-proxy scripts/cloud-fleet.mjs binding --server "$TLDA_FLEET_SERVER"
node --use-env-proxy scripts/cloud-fleet.mjs inbox --server "$TLDA_FLEET_SERVER"
node --use-env-proxy scripts/cloud-fleet.mjs ack --server "$TLDA_FLEET_SERVER" < ack.json
node --use-env-proxy scripts/cloud-fleet.mjs chat --server "$TLDA_FLEET_SERVER" < chat.json
node --use-env-proxy scripts/cloud-fleet.mjs roster --server "$TLDA_FLEET_SERVER" < roster.json
```

Construct `ack.json` from the returned `fetched_receipt` and only the fetched
`event_ids` actually received. Fetch again after restart or the 15-minute expiry.
The CLI retains MCP `content` blocks alongside these structured fields, including
inline base64 images and delivery notices. Consumers must inspect those blocks
to see a completed view; an attachment URL or preparation receipt alone is not
image delivery. Inbox responses allow the hosted image budget plus base64/text
overhead, while other responses retain the smaller text limit. The CLI does not
render images or start a subsequent turn.
Direct `chat` requires an explicitly approved `fleetChat` scope on the existing
binding; `roster` additionally requires existing `fleetRead` permission. Before
activation, the existing `reply` command continues to work unchanged. Do not
change bindings, refresh a working probe's catalog, or replace active numbered
probe calls as part of a source-only migration.

For an enabled binding, `chat.json` follows local inline chat conventions:

```json
{"to":"fleet:colleague","message":"Here is the result.","request_id":"result-17"}
```

`to` accepts the same names, IDs and label expressions as local chat.
`max_recipients` defaults to 5. Optional `reply_to` references a canonical readable
event, including an addressed delegation input; it supplies context and never
chooses the destination or grants access.
Use `amend_id` with `message` to correct your own message for its original
recipients, without `to` or `reply_to`. Local filesystem `file`/`selector` body
forms remain local. `roster.json` accepts the local `filter` and `limit` arguments
(default 50, maximum 500); a limited result is not the entire fleet. Scoped
bindings see only their approved destinations, including in counts and resolved
name references. Discovery does not wake agents or mark mail read.

Supply a stable `request_id` for recoverable explicit retries (letters, digits,
`_`, `-`, 1–100 characters). Identical retries return the original event;
conflicting reuse is refused. A new message needs a new ID. If omitted, the
server generates an ID and returns it; after a lost response that ID may be
unknown, so do not blindly retry. The finite client never retries automatically.
Local retry comparison uses authored arguments and selected body text before
automatic document/preamble versions and upload references are regenerated.
The existing durable outbox and canonical event retain the first send's captured
context on retry; changed authored content is still a conflict.
Acknowledging input means read, not completed; chat does not close a task.

Migration is receiver-first. Keep the old canonical `reply` endpoint and CLI
action callable while existing automation uses them. For an approved consumer,
translate `{event_id,message,request_id}` to
`{to:<canonical original sender>,reply_to:event_id,message,request_id,max_recipients:1}`.
The old and new calls reuse the same reply deduplication key; an ambiguous old
send must not become a second message when its tool name changes. Enable the
new catalog only after source review and explicit binding-scope approval, then
refresh that consumer, verify ordinary direct chat/discovery and cross-name
retry behavior, and migrate its guidance/probes deliberately. New enabled
catalogs advertise `chat`, not `reply`; unchanged bindings keep their old
catalogs. Retire the old endpoint/action only after every known consumer and
numbered probe is migrated and verified. There is no permanent second reply UX.

Before this adapter is deployed, existing passive `GET /api/tasks` and
`GET /api/fleet-table` can provide bounded task/roster reads under the deployment's
normal access controls. A parent can delegate an explicit task to an existing
cloud session and receive its result on turn completion. That is useful compute
capacity, but it is not independent fleet registration or automatic chat wake.
`GET /api/my-task` updates heartbeat, so it is not a harmless diagnostic read.
Ordinary nonhuman login/mint routes require native spawn/daemon lifecycle. The
existing `subagent-observed` transport action can mint a genuine child of a live
canonical parent without a shell; it also couples child lifetime to that parent.
Only use it for an actual verified parent/child relationship with explicit
registration authority. This client does not register identities, substitute
fake presence, or reserve an unattended native shell.

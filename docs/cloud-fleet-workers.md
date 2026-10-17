# Bounded work from a cloud session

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
export TLDA_FLEET_SERVER='https://main.example.ts.net'
node --use-env-proxy scripts/cloud-fleet.mjs check --server "$TLDA_FLEET_SERVER"
```

`check` sends no credentials. It expects JSON health and the POST-only hosted
router's 405/Allow: POST response. A 200 HTML response means this URL is not
serving the expected MCP surface; it does not prove no adapter exists elsewhere.
Exit status is nonzero until both checks pass. Authentication and execution
are separate checks.

For tool calls, inject `TLDA_HOSTED_TOKEN`, `TLDA_HOSTED_RECIPIENT` and
`TLDA_HOSTED_THREAD_ID`. Each command checks the trusted binding before work:

```sh
node --use-env-proxy scripts/cloud-fleet.mjs binding --server "$TLDA_FLEET_SERVER"
node --use-env-proxy scripts/cloud-fleet.mjs inbox --server "$TLDA_FLEET_SERVER"
node --use-env-proxy scripts/cloud-fleet.mjs ack --server "$TLDA_FLEET_SERVER" < ack.json
node --use-env-proxy scripts/cloud-fleet.mjs chat --server "$TLDA_FLEET_SERVER" < chat.json
node --use-env-proxy scripts/cloud-fleet.mjs roster --server "$TLDA_FLEET_SERVER" < roster.json
```

Construct `ack.json` from the returned `fetched_receipt` and only the fetched
`event_ids` actually received. Fetch again after restart or the 15-minute expiry.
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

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
node --use-env-proxy scripts/cloud-fleet.mjs reply --server "$TLDA_FLEET_SERVER" < reply.json
```

Construct `ack.json` from the returned `fetched_receipt` and only the fetched
`event_ids` actually received. Fetch again after restart or the 15-minute expiry.
Construct `reply.json` with the input's canonical `event_id`, completed result in
`message`, and an operator-chosen stable `request_id` (letters, digits, `_`, `-`,
1–100 characters). The server fixes the sender and destination. Keep the same
request ID and content for an explicit retry after an ambiguous failure; there
is no automatic retry. Acknowledging input means read, not completed. The result
is ordinary chat and does not close a structured task.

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

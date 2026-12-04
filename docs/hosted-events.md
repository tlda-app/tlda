# Hosted session notifications through MCP Events

The opt-in hosted adapter exposes `/mcp/hosted` on the unified server. It sends
notifications selected by existing TLDA subscription policies to a verified MCP
callback. Mail remains in the canonical fleet `events` and `recipients` tables.
The hosted platform owns session execution; this route needs no local daemon or
fabricated process presence.

Start with [Cloud agent setup](cloud-fleet-workers.md) for the host-specific
connection and notification checklist. This page is the operator/protocol reference.
Local tests do not establish automatic hosted-child resumption. A webhook's successful
HTTP response proves callback receipt only. It does not prove that a turn began,
mail was read, or work completed.

## Browser users and administrator responsibilities

The intended user experience is browser-first TLDA, including on Windows. A
professor or student signs in and sends an ordinary TLDA message. That message
must automatically cause the next turn in the existing hosted session, including
after its previous turn has ended. End users must not need Terminal.app, a shell,
tmux, a local daemon, a Mac, or manual forwarding into a cloud task. Operator
setup scripts are cloud provisioning tools, not professor prerequisites.

Administrators handle the endpoint, deployment secrets, fleet identity/thread
binding, callback allowlist, plugin installation, and event automation. Before a
live rollout, the authorized owner must approve the deployment/access scope and
the connection and automatic event handling. Any required account consent belongs
in the browser connection flow. Those one-time approvals must not become a
per-message task creation or relay step for ordinary TLDA users.

The remaining sections are an administrator/developer reference. Their protocol
details and commands are not an end-user onboarding flow. Installation without
automatic-resumption proof means this adapter alone does not establish
classroom readiness. For bounded work during an existing cloud turn, see
[Cloud fleet workers](cloud-fleet-workers.md).

## Private connection

The team-owned tailnet is the network boundary. The finite cloud client can use
the scoped adapter credential directly through an authorized tailnet connection.
No OAuth provider or public ingress is needed for that client.

For a ChatGPT connection, the documented [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
keeps the upstream private. Its [static MCP headers](https://github.com/openai/tunnel-client/blob/v0.0.16/docs/configuration.md)
support secret environment references. Configure `mcp.extra_headers.Authorization`
as `env:TLDA_HOSTED_AUTHORIZATION`, whose value is the complete `Bearer <secret>`
header. Optional discovery headers use `mcp.discovery_extra_headers`.
The tunnel control-plane API key is a separate credential. Restrict tunnel access
to the intended team workspace and recipient binding.

This supports a connection with no browser OAuth and a privately injected
upstream credential; configuration alone does not verify an installation.
Verify actual `server/discover`, tools, and event subscription in the intended
hosted surface before claiming success. A legacy `initialize` probe is insufficient.
Keep secrets in deployment storage, never URLs, prompts, or this repository.

## Deployment configuration

To expose only the endpoint before a real worker binding exists, explicitly set
this in deployment-owned `server.yaml`:

```yaml
exposeHostedEndpoint: true
```

Without `hostedEvents`, GET returns 405 with `Allow: POST`; POST requests return
HTTP 503 and a JSON-RPC configuration error naming the missing binding fields.
No worker can authenticate or call tools in this state. Omit the exposure option
to preserve the unconfigured deployment's existing behavior. A configured
`hostedEvents` binding continues to activate the original authenticated adapter.

For authenticated discovery, add the following to deployment-owned `server.yaml`
using actual verified identifiers. Start with an explicitly empty callback
allowlist if the platform has not yet supplied its destination:

```yaml
hostedEvents:
  namespace: test-deployment
  callbackOrigins: []
  bindings:
    - recipientId: fleet:disposable-hosted-agent
      hostedThreadId: existing-hosted-thread-id
      tokenEnv: TLDA_HOSTED_TEST_TOKEN
```

The example is not a runnable platform configuration. Keep `namespace` stable
for the lifetime of this deployment's fleet database. Each binding needs a
different existing nonhuman, nondead fleet identity and hosted thread. Token
variables and secret values must also be distinct except within an explicitly
configured cloud owner: Claude sessions sharing an `accountContext`, or OpenAI
conversations sharing `openaiCloud.owner`. See
[Claude cloud workers](claude-cloud-workers.md) and the OpenAI routing section
below. Claude shared tokens require the session header. Provision a randomly
generated secret of at least 32 bytes through the deployment's secret store.
The server rejects values shorter than 32 characters, unauthorized sharing, and reuse of the ordinary read, write,
or agent token. Authentication is enforced even when general TLDA token gating
is disabled. Tool execution uses only the selected binding's capabilities.

The platform supplies its callback URL and signing secret in `events/subscribe`,
after authenticated `server/discover` and `events/list`. An empty allowlist lets
discovery, catalog reads and the bound worker's existing tools work, but disables
all callbacks, including previously stored subscriptions. It does not remove
those stored records.

### Optional document reading

Document access is disabled unless the operator explicitly sets
`documentRead: true` on that recipient's binding. This grants read-only access
to existing TLDA projects through the server's normal document APIs. It does
not introduce another project registry, login, source copy, or editing tool.
The existing document authorization checks and capture refusals still apply;
an all-project grant does not bypass a refusal from those APIs or readers.
Source remains on the live TLDA server, independent of cloud sandbox uploads.
The scoped credential stays private and unchanged; the server performs only
the bounded reads exposed by these tools.

An enabled binding gains five tools (`server/lib/hosted-documents.mjs`):

- `documents`: list/search permitted projects, or pass `project` to list its
  source files and rendered pages. `offset` and `limit` page the results;
  `nextOffset` is null at the end.
- `ref`: read synchronized source with `project`, optional `file`, optional
  `version` / `sourceRevision` for historical reads, and a source window
  (`startLine`, `lines` or `endLine`, at most 400 lines). The result reports
  the revision returned with those source bytes, the exact returned line window,
  total lines and whether more remain. A source response without a revision
  refuses rather than guessing from project metadata.
- `view`: use the local reader's chapter heading/line or deck slide/fragment
  selectors and chapter controls. A receipt returns promptly; the canonical
  operation-mailbox completion reaches the bound recipient's existing inbox.
  It carries the captured text, artifact identity, rendered revision/build,
  and the separately observed current accepted-source revision. These revisions
  may differ when source advanced before a newer page was rendered.
- `annotations`: read project annotations and highlights for a permitted project.
- `document_search`: search text inside permitted project documents.

Hosted `inbox` delivers verified view completion images as native MCP image
content blocks, alongside its structured message batch and acknowledgment
receipt. It verifies the upload path and image hash; it never treats an
arbitrary URL or local path in message text as a file-reading request. Inline
delivery is bounded to the existing image count/byte limits. Omitted or failed
images are reported explicitly; a textual image URL is not proof of delivery.
Disabling a binding's document scope stops further image hydration without
deleting its ordinary mailbox messages or changing its event subscription.

Capture uses the existing local document/deck drivers against served app pages.
The serving machine needs Playwright's matching Chromium binary. Provision it
through the approved deployment process; the adapter never installs browsers.
After enabling these tools, refresh the hosted client's stored tool definitions
and verify source and image delivery in that client. A receipt or webhook
acknowledgment alone does not prove an image was inspected or a new turn began.

After authenticated discovery works, explicitly request event monitoring. The
first subscription attempt is rejected before any callback request, verification
or database write. For a structurally valid HTTPS callback, the authenticated
JSON-RPC error includes only `data.callback_origin` and the configuration field
requiring approval. The server also logs that rejected origin alone, so the
operator can approve it even when the connector presents only a generic error.
It never returns or logs the callback path, query or signing secret. No pending
subscription or approval record is created.

The operator must verify that the reported origin belongs to the intended
platform request; a bearer holder's proposed URL is not approval. Add that exact
origin to deployment-owned `callbackOrigins`, apply it through the authorized
server lifecycle, then explicitly retry subscription from the platform. The new
request must still pass all URL/DNS/TLS checks and the signed verification
challenge before activation. Do not use a guessed origin, wildcard or automatic
trust. If a retry supplies a different origin, it requires its own approval.
The connector's presentation of this error and retry flow still needs live
validation; authenticated discovery alone does not prove event delivery.

The operator supplies the thread binding after verifying it against the hosted
platform. Message content, subscription arguments, and tool arguments cannot
replace that binding. `hosted_binding` returns the trusted pair. A binding does
not itself create a hosted session or grant permission to send it a message.

### Optional OpenAI conversation routing

This source supports selecting an explicitly configured member of one OpenAI
connection using `_meta["openai/session"]`. The existing bearer credential
authenticates the connection owner. The metadata and `X-Tlda-Hosted-Thread`
header are **caller-controlled selectors**, not signed provider context or
independent proof of task identity. A bearer holder can select any configured
member of that credential's owner group. This provides conversation attribution;
it does not isolate tasks from a holder of the shared credential. Approve that
authority explicitly before activation. Use separate credentials when that
authority sharing is unacceptable. No claim that OpenAI originated a request is
derived from its metadata, client name, or callback origin.

Add `openaiCloud: {owner, sessionHash}` only to approved bindings. `owner` is a
deployment-owned connection label, not an OpenAI account assertion. `sessionHash`
is the full lowercase SHA-256 fingerprint of the opaque conversation metadata;
it is not a credential or the public hosted task ID. Each owner needs distinct
fingerprints and each binding retains its canonical recipient and hosted task.
For example, replace these placeholders in private deployment configuration:

```yaml
recipientId: fleet:existing-worker
hostedThreadId: <verified-existing-hosted-task>
tokenEnv: EXISTING_OPENAI_OWNER_TOKEN
openaiCloud:
  owner: approved-connection
  sessionHash: <full-64-character-lowercase-conversation-fingerprint>
```

The same token variable and value may be shared only within this explicit owner;
cross-owner and Claude/OpenAI sharing are rejected. Omitted `openaiCloud` preserves
legacy and Claude routing. On an enrolled connection, a tool call without a
recognized conversation refuses with 403; it does not inherit the parent. An
explicit bearer-owned thread header remains available for operator configuration
readback. When both selectors are supplied, they must select the same member.
The selected binding's document, fleet and chat scopes, receipts and retry
identity apply without combining permissions from other members.

Generic discovery can omit conversation metadata. It advertises the live members
and available tools authorized by that credential, without claiming a reserved
member. Event subscribe/refresh/unsubscribe can also omit conversation metadata:
their explicit `arguments.recipient_id` must name a member authorized by that
credential. Any supplied conversation or thread selector must agree with it.
Existing callback verification, allowlists, persistence, expiry and mutation
serialization still apply. Owner enrollment preserves existing parent callback
ownership when its namespace, canonical recipient, hosted task and credential
remain unchanged. It creates no subscriptions and starts no hosted turn.

Before enrollment, an authenticated native `hosted_binding` call returns the
usual pair plus `conversation_fingerprint` when valid conversation metadata is
present. It exposes no raw session, subject or bearer and performs no enrollment.
After enrollment, `configured_conversation_fingerprint` also reports the loaded
selector. Keep selectors in private deployment configuration. A truncated trace
digest cannot supply the full selector. A header-only operator read confirms
loaded configuration; it does not prove native conversation selection.

A request whose bearer authenticates no owner is refused with HTTP 401 and
`WWW-Authenticate: Bearer`. Every refusal after the owner authenticates -- an
unknown, unbound, conflicting or missing selector, or an unavailable recipient --
is refused with the same generic HTTP 403 and no `WWW-Authenticate`. The caller
already holds a valid credential, so 403 reveals nothing new to it. A 401 there
would tell an MCP client that its credential is bad, and a static-bearer
connection such as the ChatGPT tunnel cannot re-authenticate. ChatGPT's
reconnect needs a browser OAuth setup URL, and this endpoint serves none. Private bounded
control-plane traces record `hosted.request-denied` with a fixed rejection
category. Failed owner authentication records that category alone. Only after
owner authentication succeeds can a denial record the configured OpenAI owner
and full SHA-256 fingerprint of a valid conversation selector; malformed or
oversized selectors have no fingerprint. Raw selectors, bearer credentials and
other request metadata are never retained in these denial observations. Observer
failure cannot authorize a request or prevent its refusal. The accepted-request
metadata trace remains separate, with its existing keyed, truncated digest.
The trace store is in memory and holds minutes; the server log keeps the same
outcomes past a restart. Each accepted request logs `[hosted-events] request
accepted:` with its recipient, method, tool, metadata key names, keyed session
digest and `openai/request_id` (printable ASCII, at most 200 characters), the id
a client reports for a failed call. Each denial logs `request denied:` with its
observation. An unexpected failure logs `request failed:` with the error's name
and message on one line of at most 300 characters; the caller still receives the
generic internal error.

These private denial fingerprints support diagnosis and a reviewed explicit
configuration proposal, not automatic enrollment or proof of provider-signed
identity. Identify a subsequent genuine request from the affected conversation;
do not derive its selector from a public ChatGPT URL or replay a guessed selector.

The existing Mac role apply path admits explicitly configured new OpenAI members
for one existing owner, or one unchanged non-Claude parent enrolled with
`openaiCloud` together with one or more explicit new members. Every new member
must preserve that owner's credential variable and read/chat scopes. Existing
members cannot be rewritten, and duplicate recipients, hosted threads and
conversation fingerprints remain rejected. Existing Claude and other bindings,
callback settings and unrelated configuration must remain unchanged. It retains
exact prior authority. Recovery stops the roles, restores authority, then starts
and verifies the old configuration. Recovery can itself fail: if its stop fails,
restoration is not reached and the command reports rollback failure. Prior files
being retained does not guarantee restored authority or service. Code
deployment with the old configuration followed by binding activation requires
two separate interruptions of testing, preview, static, executor,
preview-integration and voice. Neither stage runs as part of source preparation.
Before activation, review the exact diff and approve the owner-sharing scope.
After activation, require native parent/worker binding and inbox/ack/chat checks,
preserved Claude access, and an actual later worker turn from its own verified
subscription. Isolated HTTP tests and callback receipt do not establish that
hosted acceptance.

### Shared adapter operation

Use one unified-server process for this adapter. Its subscription mutations,
in-flight coalescing, and receipt signing key are process-local; multiple replicas
do not coordinate them. Persist the canonical fleet database, including its
`hosted_event_subscriptions` table. That table contains callback URLs and signing
secrets: protect the database, WAL files, and backups as credentials.

Expose only the intended authenticated HTTPS endpoint through the approved
ingress. The adapter has no browser-origin allowance, proxy bypass, or insecure
TLS mode. Outbound callback HTTPS and DNS must be available. A `callbackOrigins`
entry is an exact HTTPS origin, not a suffix, wildcard, or path permission. Do not
broaden the allowlist to make a failed destination work. Resolve and approve the
exact target before activating callbacks. A Mac role uses [guarded role deployment](../scripts/imac-role/README.md);
[Push-to-deploy](live-deploy.md) of `testing` forwards to that role's receiver; the Fly deploys it still documents (`pic` and the other `pic-*` boxes) do not update it.

## Optional read-only fleet inspection

The source candidate adds `fleetRead: true` on an existing hosted binding. Omitted
or false leaves its catalog and access unchanged. This is fleet-wide task/event
visibility, matching local agents; it requires explicit scope approval before
activation. It does not change document authorization (`documentRead`), message
subscriptions, credentials, task ownership, heartbeat or canonical read state.

| Tool | Bounded read contract |
| --- | --- |
| `tasks` | `{limit?, cursor?}` lists active tasks with canonical owner, delegator, status, timestamps and task-detail reference; maximum 50, default 20. Returns `total`, `has_more`, `next_cursor`, and `observed_at`. `{task_id, offset?}` reads the complete current task record, including brief, blockers, criteria and recorded checkpoints/reports. |
| `thread` | Select exactly one of `{agent_id}`, `{task_id}`, `{message_id}`. An agent ID reads all traffic involving that canonical identity, including owned task transitions; it is not the local tool's two-party `agent` shorthand. Task selection reads events explicitly attached to that task. Lists accept `limit?` (1–50, default 20), `before_id?`, and `types?`; use `types: ["activity"]` for recorded tool calls. Pages select newest IDs, display ascending IDs, and return `has_more`/`next_before_id`. ID order is insertion order; backfilled timestamps can differ. |

Task descriptions and history bodies are previews capped at 1,600 characters;
`text_truncated` reports that cap. History uses the same tool/card Markdown
emitter as local thread reads, with explicit argument/result preview limits.
Recipient previews cap at 20 and report their total/omission. Read full records
using `tasks({task_id})` or `thread({message_id})`: `content` is a JSON text window
of at most 24,000 UTF-16 characters, with `offset`, `total_chars`, `next_offset`,
and a SHA-256 `revision`. Continuation must send that `revision` with the next
offset; a changed record refuses rather than mixing versions. Restart at offset
zero after a change. Concatenate windows before parsing. This preserves exact stored metadata and
recorded tool inputs/results; a missing recorded result remains missing evidence.
Task status alone is not verification of the work it describes. Reads never
acknowledge inbox messages or claim a task.

The intended cloud interaction is an ordinary request to inspect progress: the
assistant lists tasks, follows the owner/task/event references, and reads complete
records where needed. For documents it uses the existing `documents` → `ref` →
`view` → completion-inbox/native-image path. Users need no file uploads or new
frontend controls. Tool installation, stored-catalog refresh and actual hosted
image inspection remain acceptance requirements.

Source checks use the real fleet store worker and hosted HTTP router with isolated
test state; they do not certify a deployed connector or actual hosted model turn:

```sh
node --test server/lib/hosted-fleet-reader.test.mjs server/lib/hosted-documents.test.mjs server/lib/hosted-events.test.mjs
```

Activation requires review and integration of this source and the existing reader
candidate, approval of `fleetRead: true` for the intended existing binding, the
reader's previously specified document configuration/browser provisioning, an
authorized canonical deployment/restart, and a catalog refresh. Keep identity,
thread, credential and event subscriptions unchanged. In the actual hosted chat,
verify current ownership against TLDA, read a real agent's recorded tool activity,
follow continuation on a long record, and inspect chapter/deck native images.
These live operations are not performed by the source tests.

## Protocol and tools

### Prepared messaging parity and activation boundary

The source supports an optional `fleetChat` grant on an existing binding:
`{mode: "local"}` permits ordinary canonical local-agent destinations;
`{mode: "scoped", to: "approved-label | fleet:colleague"}` limits destinations
using the existing recipient-expression resolver. Absent or `false` preserves
the existing sender-bound replies and catalog. No deployment configuration is
changed by preparing this code. Read permission never grants send permission.

An enabled catalog exposes one inline `chat` tool with local `to`, `message`,
`max_recipients` and `amend_id` conventions, plus shared optional `reply_to` and
`request_id`. Sender identity is always derived from the authenticated binding;
caller-provided sender, thread or scope overrides are refused. Actual resolved
recipients are checked before canonical insert/delivery and before amendments
to the original recipients. `reply_to` must name a message already readable by
the binding (addressed to it, authored by it, or covered by approved `fleetRead`);
it does not authorize sending to that event's author or reading other history.
Addressed task/delegation inputs remain valid references during legacy reply
migration. The canonical event reference check agrees with the hosted reader.
Request IDs and argument fingerprints are retained in canonical event metadata;
identical retries survive restart, while conflicting reuse is rejected. The
supporting partial index is built by the ordinary store schema initialization;
deployment review must account for its scan of existing event history.
Local request fingerprints use authored arguments and selected body text,
excluding automatic document/preamble/upload context. The original context is
retained by the existing outbox/event on an identical retry. Overlapping requests
with the same identity and different authored content are refused before replay;
identical overlapping sends still coalesce.

`roster({filter?,limit?})` additionally requires `fleetRead: true`. It reuses
the ordinary fleet-table projection and case-insensitive roster filters. In
scoped mode rows, name-resolution references and totals are restricted before
disclosure; it grants no additional thread/document reads. These reads do not
change heartbeat, subscriptions or mail state. Ordinary canonical delivery
policy still decides whether an accepted chat is notified, queued or held.
Neither a send result nor a webhook receipt proves a future hosted turn.

Legacy `reply` remains callable for working automation, including after a new
catalog is enabled. This retains its existing sender-bound authority; the
configured direct-chat grant adds destinations rather than revoking that old
capability during migration. Follow the receiver-first migration and exact
argument translation in [Cloud fleet workers](cloud-fleet-workers.md). Do not
disable probes/triggers or silently refresh active catalogs. Removing legacy
callability requires verified consumer migration and a subsequent approved
change, not an indefinite duplicate advertised tool.

Activating either mode is a separate access decision: the same scoped credential
would gain new outbound destinations and, with approved `fleetRead`, agent
discovery. Review the exact binding and destination expression/mode before
configuration, canonical deployment/restart and consumer catalog refresh. Source
tests use isolated servers/stores; real hosted direct-send, discovery and
post-turn notification acceptance remain separate deployment evidence. No
credentials, identity mapping, callback subscriptions or platform routing are
provisioned by this source change.

The endpoint implements the small MCP `2026-07-28` HTTP surface required by
[ChatGPT MCP Events](https://developers.openai.com/plugins/build/mcp-events).
It uses `server/discover`, not an `initialize` handshake or an HTTP session.
The existing stdio SDK endpoint is unchanged. Each POST carries one JSON-RPC
request and `Authorization: Bearer <scoped-secret>`. Bodies are capped at 256 KiB;
compressed requests and other content types are rejected.

Clients send `Content-Type: application/json`,
`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`,
and `Mcp-Method` matching the method. `tools/call` also needs matching `Mcp-Name`.
Every request's `params._meta` contains:

```json
{
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { "name": "review-client", "version": "1" },
  "io.modelcontextprotocol/clientCapabilities": {}
}
```

These fields follow [MCP versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
and [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).
Successful responses include `resultType: "complete"`. Invalid input produces
numeric JSON-RPC errors; unexpected database/runtime failures return HTTP 500,
code `-32603`, and a generic message without internal details.

| Method or tool | Scope and behavior |
| --- | --- |
| `server/discover` | Advertises tools and events for this authenticated connection. |
| `events/list` | Lists `tlda.inbox.notification`, filtered to the configured recipient. |
| `events/subscribe` | Accepts that name, `arguments: {recipient_id}`, and `delivery: {mode: "webhook", url, secret}`. Grants at most one hour per lease, including for omitted/null `ttlMs`; expiring active callbacks are automatically re-proved and renewed by the server's renewal sweep (`startRenewalSweep()` / `reproveExpiringCallbacks()`). Only one active callback per binding. Non-null replay cursors are rejected. |
| `events/unsubscribe` | Uses the same name, arguments, and delivery mode/URL, without the secret. Scoped and idempotent. |
| `hosted_binding` | Takes `{}` and returns `recipient_id` and `hosted_thread_id`. |
| `report_turn` | Claude cloud bindings only. Takes `phase` (`start` or `end`), the exact bound `hosted_thread_id`, and the hook's `prompt_id`. Reports only that worker's turn through the existing runtime evidence path. Start expires after 30 minutes unless a matching end arrives first. Does not read mail, change grants or alter delivery. |
| `inbox` | Takes optional `limit` (1–100; default 50) and `view` (`default` or `recent`). Default selects the oldest unread page; recent selects the newest bounded window, returned chronologically. Returns messages, selected `view`, `unread_count`, `has_more`, and `fetched_receipt`; leaves mail unread. The 24,000-character text budget can return fewer than `limit` while `has_more` is true. |
| `ack_inbox` | Takes `fetched_receipt` and `event_ids`. Marks only IDs from that fetched batch read. Returns IDs newly marked read; repeating an acknowledgment can return an empty list. |
| `reply` | Takes `event_id`, `message`, and stable `request_id`. Sends canonical fleet chat from the bound worker to the canonical sender of an event addressed to it. Accepts no sender/destination override. Maximum 64,000 UTF-8 bytes and characters. |

Call tools through `tools/call`; tool definitions come from `tools/list`. Fetch
and acknowledge successive batches until no unread messages remain. `has_more`
reports omitted unread messages even when the fetched batch is below `limit`.
Acknowledging a batch after reading it lets the next default fetch advance;
leaving a batch unread can make subsequent fetches return the same page.
Use `view: "recent"` to inspect new messages without acknowledging older context.
Both views share canonical read state, and each receipt authorizes only its own
fetched batch. A receipt
lasts 15 minutes and is bound to one recipient/thread/credential configuration.
Its HMAC key is held only by the server, so a bearer holder cannot mint receipts
for unfetched mail. Restarting the server invalidates outstanding receipts:
fetch again. A network error after acknowledgment can leave mail already read;
retrying the same still-valid receipt is safe. Read acknowledgment does not report
task completion.

Reply is permitted after reading the input and after its fetch receipt expires.
The canonical event's recipient set supplies authorization. Identical content,
request ID, input event and binding reuse the normal chat dispatcher's durable
deduplication key. Different content is a new send. The returned event IDs prove
storage, not delivery or task completion. The tool does not close structured tasks.

Native parent-notification acknowledgment now requires explicit event IDs and
canonical read state too. Older clients omitting IDs get an acknowledgment count
of zero; upgrade their MCP client to stop repeated parent notices. They cannot
accidentally clear later or unread messages.

## Callback behavior and failures

Before activating a route, the adapter signs a fresh random challenge and
requires its constant-time echo in a successful response. Verification is cached
for five minutes for the same binding, destination, and secret. A changed secret
requires verification; active rotation signs with both keys for 60 seconds.
Subscriptions survive restart until their granted expiration. Changing the
namespace, recipient/thread binding, or bearer secret invalidates old ownership.

Every connection resolves DNS anew, rejects nonpublic results (including a mixed
public/private answer), pins the selected address, and verifies TLS against the
original hostname. IP-literal URLs and redirects are forbidden. The classifier
also excludes special ranges omitted by the pinned IP library, with conservative
IPv6 exclusions based on the [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/)
and [IPv6 registries](https://www.iana.org/assignments/iana-ipv6-special-registry/).
These checks apply to both verification and delivery.

Events contain a stable logical event ID, canonical timestamp, recipient,
configured thread, and canonical TLDA event ID. They contain no message text or
instructions. Each request uses Standard Webhooks signatures over the exact body
bytes. Delivery tries at most three times, with one- and two-second backoff and a
ten-second deadline per attempt. Each retry keeps the event ID/body and signs
again. Access, subscription expiration, and unread state are rechecked first.

| Result | Adapter action |
| --- | --- |
| 2xx | Records callback receipt only; leaves inbox unread. |
| 410 | Stops this delivery and removes the matching subscription unless it was concurrently renewed. If persistence fails, reports `subscription-removal-failed`; it does not retry this terminal delivery. |
| Other 4xx except 429, including 413 | Stops this delivery; leaves mail unread. |
| Redirect or forbidden destination | Stops without following or bypassing it. |
| 429, 5xx, connection failure, timeout | Retries within the bound, then reports failure; leaves mail unread. |

Delivery status is decided from response headers; a slow or oversized response
body cannot turn a terminal response into a retry. Challenge echoes are bounded
to 64 KiB. Unsubscribe prevents subsequent attempts; a request already sent can
still arrive. A 410 cleanup failure leaves the subscription record present, so
later events may attempt that callback until cleanup succeeds or it expires.
The `hosted-event.notify` control-plane trace distinguishes `callback-accepted`
from `not-accepted`; neither claims a hosted turn started.

## Restart, replay, and cleanup

**There is no durable notification outbox or replay cursor.** Subscriptions and
unread mail persist, but pending delivery attempts and coalescing do not. A crash
between storing mail and posting its notice, downtime, exhausted retries, or an
expired subscription can leave unread mail without a future automatic notice.
Re-subscribing does not replay it. Repeated notifications can also occur after
ambiguous network failures; consumers must tolerate the stable event ID appearing
again. This is not an exactly-once or guaranteed-resumption service.

Recover by explicitly fetching the canonical inbox after reconnecting/restarting
and acknowledging only received IDs. Do not describe that manual recovery as
automatic hosted-session delivery. Receipt expiration/restart requires a new
fetch; it never silently acknowledges mail.

For normal teardown, unsubscribe while the credential is valid, verify that the
route is inactive, revoke the dedicated credential, then remove the opt-in binding
and restart through the standard server procedure. Retiring the disposable agent
also stops access. Revocation through deployment environment changes requires
restarting the running process. Expired or invalidated subscription records may
remain in the database; treat their contents as sensitive under the normal
database retention policy. Do not erase canonical mail to clean up a transport.

## Verification boundary

From the approved source checkout, with dependencies installed and no repository
`.env`, run the isolated tests below. They launch this checkout's server on
loopback with disposable configuration, credentials and databases:

```sh
node --test scripts/cloud-fleet.test.mjs server/lib/hosted-events.test.mjs server/lib/hosted-events-wire.test.mjs
npm run lint:guards
```

The tests use isolated state and disposable credentials. They exercise the real
fleet store, HTTP adapter, canonical unified-server chat dispatch, and a local
callback receiver. The local receiver substitutes transport only in the test;
the real server rejects its deliberately private destination. HTTPS option tests
inspect pinning and TLS settings without proving a public TLS handshake.

The integrated test also runs the finite cloud client through inbox fetch,
acknowledgment, work-result reply and concurrent/repeated deduplication into the
canonical sender's inbox. Its computation is test code, not a hosted model turn.

An authorized hosted acceptance test still needs the authenticated installation,
exact deployment target, existing child binding, and a short-lived platform
subscription. The platform delivers an event to the subscribed chat; the thread
ID in an event is not a platform routing command. The intended parent must use
the trusted mapping to resume that same existing child automatically as part of
the authorized event handler; a human relaying the notice fails acceptance.
The test must let the
parent and child finish their turns, send a unique TLDA message afterward, observe
an automatic new turn in that child, and verify its fetch and exact acknowledgment.
A callback 2xx, an already-running test client, or a manually sent parent probe
does not establish that complete chain. Deployment, installation, message sending,
and subscription creation each require their applicable authorization.

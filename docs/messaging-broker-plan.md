# Replacing the fleet messaging transport with JetStream

Plan for [tlda-sandbox/tlda#17](https://github.com/tlda-sandbox/tlda/issues/17).
It covers the bounded audit, whether NATS JetStream fits, a keep/replace/delete
map, migration and rollback, and the acceptance tests.

## Baseline

| ref | what it is |
|---|---|
| `e85763bf3` | sandbox `main`. The audit was read here, and its line references point here. |
| `da108f865` | `canonical-main`, the current app source. This plan's branch is based on it. |
| `8bc28552e` | deployed on testing and preview (app owner). It is an ancestor of `canonical-main`, 8 commits back. |

`canonical-main` does not descend from `e85763bf3`: they diverge at
`75131e699`, 216 commits on one side and 8 on the other.

**Reconciliation.** Across the transport files the delta from `e85763bf3` to
`canonical-main` is +532/-140 lines in 10 files. From `8bc28552e` to
`canonical-main` it is 1 line. What changed:

- **chat:** a reused `request_id` with different arguments is now refused as a
  conflict (`client_request_key`/`client_request_hash`), one more application
  dedupe layer, kept;
- **hosted chat:** the recipient set is authorised before insert and delivery
  (`_authorizeFleetRecipients`);
- **hosted messaging:** moved into `server/lib/hosted-messaging.mjs`, with
  tools `chat` and `roster`;
- **daemon reconnect:** a same-boot reconnect no longer receives a process
  eviction;
- **daemon outbox:** bands now judge freshness by the activity's own event time
  (`event_time_ms`, with a startup migration);
- **diagnostics:** transport timing on both the daemon (`observeEnvelope`) and
  the server (`ws-transport-diagnostics.mjs`).

Unchanged:

- the notify, ack and symptom path, i.e. `attemptMcpWakeNotification`, the
  in-memory ack map, `WAKE_MCP_ACK_DEADLINE_MS` and `reportNotificationSymptom`
  (no hunks in that region);
- the MCP's `_flushUnread` and `inbox()` ack;
- the daemon outbox flush, bands and ack protocol;
- `ResilientWS` (+9 lines).

So the audit's conclusions hold on current source. The keep/replace/delete map
below stands. Its line numbers are `e85763bf3`'s and shift on
`canonical-main`.

**Integration gate.** Implementation starts from `canonical-main`, and nothing
is finalized against `e85763bf3`. If `canonical-main` moves again, the delta
is checked the same way before implementation is merged.

## What the audit found

There are two bespoke transports. Each has its own reliability machinery, and
neither redelivers a message to an agent.

**Server → agent (`/ws/fleet`).** A chat or delegate is stored in `fleet.db`:
an `events` row plus one `recipients` row per recipient. That store is the
system of record, and it is reliable. What travels to the agent is only a
pointer notice, `channel-notification` with a `wake_ack_id`
(`attemptMcpWakeNotification`, `unified-server.mjs:7562-7652`).

- The server keeps the pending ack in an in-memory map with a 5s deadline from
  `server.yaml`.
- On a missing ack the server reports a symptom to the daemon and stops
  (`:7858-7892`). Nothing retries the notice.
- A lost notice is recovered only by the next notice, or by the MCP's "N unread"
  announcement on reconnect (`_flushUnread`, `fleet-tools.mjs:7374-7395`).
- The local `inbox()` acks the whole page inside the tool call, before the
  result reaches the model (`fleet-tools.mjs:5066-5076`). Read state is
  therefore at most once.
- Pending acks, batched-delivery timers and the hosted receipt key live in
  memory, and a server restart drops them.

**Daemon ↔ server (`/ws/fleet-daemon`).** The daemon keeps a SQLite outbox
(`daemon/outbox.mjs`, `shared/sqlite-transport-outbox.mjs`). A flush loop
(`daemon/delivery-runtime.mjs:221-361`) runs over it:

- at most 100 rows in flight and 1 MiB per tick;
- six priority bands computed at selection time, plus a reserve held for
  replies;
- a 120s unanswered deadline;
- retirement only after five unanswered rows and an hour;
- an error retries on the next 0ms tick, with no backoff.

The server serializes every frame on one promise chain per connection. It
dedupes redelivery through a `daemon_outbox_processed` ledger (6.4M rows,
621 MB, at one point), and it can only ack after the handler returns, so an
unknown type is positively acked.

`docs/daemon-server-protocol.md` is partly stale:

- `handleAck` never refuses (`delivery-runtime.mjs:134-150`);
- the `retry_enqueued` gate has no callers (`edit-operation-store.mjs`);
- `source-change` is no longer a message type;
- the server→daemon outbox (`server-daemon-outbox.mjs`) has no producer, so it
  is dormant.

**Is SQLite involved?** The source shows no contention by design. Production
does not rule out storage latency:

- `fleet.db` has one connection, on a worker thread. The app owner confirmed
  that worker is live in the deployed server process.
- The app owner measured a store queue depth of 0 (max 39) in the sample.
- The slowest recorded store call, `getFleetEventsPage`, took **28,959 ms**.

So storage and queue latency stay a live factor. The broker does not remove
it: delivery no longer waits on the store, but history views still do.

The measured delivery symptoms are not lost messages. Over the last 24h there
were 229 daemon symptom reports, which are 214 distinct observations: 204
`no-channel` and 10 `channel-silent`. The mail rows for those were stored.

- `fleet.db` has exactly one connection, on a worker thread
  (`fleet-store.worker.mjs`). The 178s stalls in the record were synchronous
  scans on the main thread, which is what the worker removed.
- The `busy_timeout = 120000` exists for an offline index-build script.
- The 2026-08-18 outage was protocol-shaped: head-of-line rows that could never
  be acked.
- SQLite stays as the application store.

**Bespoke transport size.** About 2,700 LOC daemon-side and about 1,900
server-side and client-side, plus about 1,600 LOC of tests over it. The two
largest pieces are `ResilientWS` (312) and the MCP outbox and flush (about 400).
These totals are summed from the line ranges of the mechanisms, not measured by
deletion; the deletion diff will be the measurement.

## Does JetStream fit? Yes, for delivery. Measured, not assumed

Spike: `nats-server` v2.11.9 and `@nats-io/*` 3.4.0 in an isolated sandbox.
Seven of seven checks pass.

| semantic the issue requires | result |
|---|---|
| enqueue while offline, deliver on connect without a fetch | 5 of 5 delivered in order to a fresh durable consumer |
| crash before ack → redelivered; acked → not | only the unacked message came back, `deliveryCount` 2 |
| retry of the same publish stored once | second publish `duplicate=true`, same seq |
| urgent stop not behind hundreds of statuses | STOP delivered at 3ms behind 500 statuses (counterfactual below) |
| status backlog collapses, distinct requests kept | 500 statuses → 1 (latest); 3 of 3 user requests delivered |
| client with no local broker | WebSocket client consumes durably |

**Counterfactual for the stop.** With one FIFO consumer (the shape of today's
oldest-first outbox), STOP arrived 501st of 501, after 2.7s of handling. The
priority comes from the design: control on its own subject and consumer, and
status kept as last-value per source. Ordering alone does not provide it.

**Where JetStream does not reach:**

- **A client that is offline cannot publish durably** without running a local
  broker, and the issue forbids one. So the daemon and the MCP each keep a local
  buffer. It shrinks to one table and one rule: publish with
  `Nats-Msg-Id = row id`, wait for the PubAck, delete the row.
- **Application idempotency stays.** The daemon RPC execution ledger, the
  business dedupe (activity `operation_id`, terminal-chat tuple) and operation
  results are application logic. Broker-side dedupe covers only publish
  duplicates within the duplicate window.
- **Delivery to the harness stays.** The Claude channel notification and tmux
  send-keys are how the MCP surfaces a message. The broker delivers to the MCP,
  not into the harness.
- **Liveness stays.** Wake and remedy are the daemon's job, under
  [Notifications and liveness](notifications-and-liveness.md). The input
  changes from "no ack in 5s" to a consumer advisory such as max deliveries
  or no interest.

## Design

**Subjects and streams.** One NATS server runs next to the tlda server, with
JetStream file storage on the server's existing volume.

| stream | subjects | retention | consumers |
|---|---|---|---|
| `INBOX` | `inbox.<agent>.ctl`, `inbox.<agent>.msg` | limits, file | durable per agent per class, explicit ack, `AckWait`, `MaxDeliver`, backoff |
| `STATUS` | `status.<agent>.<source>` | `max_msgs_per_subject: 1` | durable per agent |
| `UP` | `up.<daemon>.<class>.<type>` (class: control, chat, other) | limits, file | server durable per class; `MaxAckPending` per class replaces the bands and reply reserve |
| `DOWN` | `down.<daemon>.<op>` | limits, file | daemon durable; replaces the dormant server outbox |
| `DLQ` | `dlq.>` | limits, kept | written from max-deliveries advisories, payload preserved ("never delete his data") |

**Messages carry their content.** The inbox message carries the chat or
delegate itself, not a pointer. A reconnecting MCP therefore receives what it
missed with no `inbox()` call.

- The MCP acks only after the harness has surfaced the message. That ack is
  **delivered**.
- `inbox()` remains the **read** view over `fleet.db`.
- `fleet.db` stays the system of record. Views, history, tasks and read state
  are unchanged.

**Accepted means stored and published.** The chat handler inserts the event as
today (dedupe by `client_temp_id`), publishes one message per recipient with
`Nats-Msg-Id = <event>:<recipient>`, and replies to the sender only after the
PubAck.

- If the server crashes between the insert and the publish, the sender never got
  its reply, so its own retry (same temp id) finds the stored event and
  republishes.
- The id dedupes inside the window. Past it, the MCP's consumer drops an event
  id it has already surfaced.
- No sweeper is needed.

**Priority.**

- **Control** goes on its own subject and consumer, and the client always drains
  it first: stop, cancel, interrupt, and messages marked urgent or from the
  owner.
- **Statuses** are last-value per source.
- **Distinct user requests** are never collapsed.
- **Supersession** is explicit: an amend is a new message that references the
  original, as today.
- **Execution is idempotent** by event id at the client.

**Auth and exposure.**

- Clients reach NATS over WebSocket through the tlda server's existing HTTPS
  origin: the upgrade on `/nats` is proxied to a loopback listener. No new port
  is opened.
- The NATS server uses auth callout. The tlda server validates the token each
  client already holds and grants subject permissions for that identity only.
- Users get no new credential type. The server needs one NATS account signing
  key, which is a new server secret and needs approval before production.

**Clients.**

- The MCP and the daemon use the `@nats-io` client library: pure JS, no local
  service. A clean install needs no NATS.
- Hosted (cloud and ChatGPT) agents stay on HTTP. A server-side bridge consumer
  per hosted binding posts the webhook, with JetStream redelivery in place of
  today's three tries.
- The ChatGPT catalog gap (`reply` advertised, `chat` absent) is separate and
  belongs to its existing owner. This plan does not touch that transport.

## Keep / replace / delete

| mechanism | fate |
|---|---|
| `fleet.db` events, recipients, tasks, history, read state, dedupe indexes | **keep** |
| identity, login route proof, roster, subscriptions, addressing | **keep** |
| daemon RPC execution ledger, business dedupe, operation envelope ids | **keep** (ids move into headers) |
| harness surfacing (`deliverChannelNotice`) | **keep** |
| daemon liveness and remedy | **keep**; input becomes consumer advisories |
| `channel-notification` pointer, in-memory ack map, 5s deadline, ack/nack frames | **replace** with an `INBOX` message, consumer ack/nak, `AckWait` |
| `_flushUnread` "N unread" on reconnect, batch-wake timers | **replace**: the durable consumer redelivers |
| `ResilientWS` and the reconnect buffer (MCP and daemon) | **replace** with nats.js reconnect |
| daemon flush loop: bands, reserve, inflight, byte budget, unanswered retirement | **replace** with per-class consumers, `MaxAckPending`, `MaxDeliver`, backoff, DLQ |
| server per-connection serialized chain, `daemon_outbox_processed` ledger | **replace** with per-subject ordering and msg-id dedupe plus idempotent handlers |
| MCP SQLite outbox and daemon SQLite outbox | **shrink** to an offline publish buffer: row → publish → PubAck → delete |
| `sendCoalescedDurable` login coalescing | **replace**: login becomes a durable-consumer bind |
| send-stall watchdog, one-sided heartbeats | **replace** with NATS ping/pong |
| server→daemon outbox (dormant), `retry_enqueued` store (no callers) | **delete** now |
| stale sections of `daemon-server-protocol.md` | **rewrite** to the new protocol |

## Migration and rollback

The rollout follows the repository's wire rule for independently deployed
peers. These are bounded stages, not a standing compatibility layer.

1. **Server speaks both.**
   - nats-server is deployed beside the server, disabled until explicitly
     enabled.
   - The server publishes to JetStream in addition to the old path, and accepts
     daemon and MCP clients on either transport.
   - Rollback: disable it. `fleet.db` is untouched and JetStream holds only
     copies.
2. **Clients move.**
   - The daemon and MCP release prefers NATS and keeps the old path only as a
     fallback for that release.
   - Acceptance runs on a copy of a real deployment before any live cutover.
3. **Old path removed** from the server, daemon and MCP. This is the deletion
   diff, with line counts.

**Stage 1, agent inbox over the broker: implemented, off by default.**

Server (`server/lib/fleet-broker.mjs`):

- The `server.yaml` key is
  `broker: { url, inboxMaxBytes, inboxMaxAge, duplicateWindow }`. Every field
  is required, because the limits are the capacity decision below. Optional
  fields:
  - `user` and `passwordEnv`: the server's own broker login;
  - `clientWebsocketUrl`: the loopback listener that `/nats` forwards to.
- Without the key, nothing is constructed, and the chat reply has no `broker`
  field.
- After the `fleet.db` insert and before the reply, the chat handler publishes
  one message per live, non-human recipient:
  - subject `inbox.<agent>.ctl` for urgent mail, `inbox.<agent>.msg` otherwise;
  - `Nats-Msg-Id` `<event>:<recipient>`;
  - the payload is built from the stored row.
- Before the first publish to an agent, the server creates that agent's two
  durable consumers. Mail therefore queues for an agent that has never
  connected.
- Both idempotent-retry paths publish again. So a send the broker missed is
  delivered by the sender's retry, and one it already holds comes back as a
  duplicate.
- A failed publish is reported in the reply (`broker.failed`) and in the
  trace. It is never raised. The old path is untouched.
- `/nats` is a WebSocket upgrade route.
  - It sits behind the same token check as every other non-exempt path.
  - It forwards to the loopback listener without the caller's token or
    cookies.
  - If `clientWebsocketUrl` is not set, it answers 404.

Broker configuration (`config/examples/nats-server.conf`):

- Both listeners are on loopback.
- The tlda server logs in as `tlda-server`.
- Every connection through `/nats` is the `agents` user. That user may only
  read and acknowledge `INBOX` consumers.
- **This replaces the auth callout proposed above.** The fleet socket already
  lets a token holder name any agent, so per-agent broker logins would add a
  signing-key secret without adding real protection. Scoping each connection
  to its agent needs per-agent credentials on both sockets, and that is
  separate work.

MCP (`mcp-server/lib/broker-inbox.mjs`, wired in `fleet-tools.mjs`):

- When its channel logs in, the MCP connects to `/nats`. If the server has no
  broker, it stays on the old path.
- It binds the agent's `ctl` and `msg` consumers separately, so a stop is
  never queued behind a backlog.
- It surfaces each message through the existing `deliverChannelNotice`.
  - It acknowledges a message only after the harness has it; that
    acknowledgement is "delivered".
  - It hands a message it could not surface back for redelivery 30s later.
- Both paths go through `surfaceChannelEventOnce`, so each event reaches the
  harness once, whichever path brings it first.
  - A delivery in flight is claimed, and the other path waits for it.
  - Surfaced ids are kept for the life of the process, which covers a
    republish past the duplicate window.
  - Residual: a republish that arrives after both the duplicate window and an
    MCP restart is surfaced a second time.
- The NATS client is loaded only when `/nats` answers.

Tests:

- `server/lib/fleet-broker.test.mjs` runs against a real nats-server.
- `test/chat-broker-wire.test.mjs` runs through the real server. It covers:
  - the broker down, then up;
  - a retry republishing what was missed, and the retry after a restart;
  - dead and human recipients;
  - the key absent.
- `test/broker-inbox-wire.test.mjs` runs the shipped broker config, the real
  server with token gating on, and the real MCP. It covers:
  - `/nats` refusing a caller with no token;
  - the `agents` user unable to publish mail or delete the stream;
  - mail queued while the agent was away, delivered without an `inbox()`
    call;
  - a stop ahead of a backlog;
  - one notice per message with both paths racing;
  - a refused surface coming back;
  - redelivery after a consumer died holding a message;
  - a republish past the window, dropped.
- Each check has a counterfactual that fails it:
  - no claim: two notices;
  - no long-lived record: the late copy is surfaced;
  - an unrestricted `agents` user;
  - urgent mail sent on `msg`;
  - an acknowledgement where the hand-back should be;
  - no retry republish;
  - a random msg id.

Not in this stage:

- Deployment: running nats-server beside the server on Fly, its volume
  directory, and the `TLDA_BROKER_PASSWORD` secret. That needs the
  deployment owner's approval, as does the capacity proposal below.
- Hosted (cloud and ChatGPT) agents. They stay on HTTP.
- The daemon's streams (`STATUS`, `UP`, `DOWN`, `DLQ`). These are the
  daemon-transport half of the plan.
- Removing the old path, which is stage 3. Until then an agent that reconnects
  also gets the old "N unread" summary.

**Known gap, separate work: inbox and read state as a subscription view.**
The model (Skip, 2026-10-24): there is no "mail to me" mechanism. An address is
data on the message, `to:me` is one subscription like any other, and a reader's
inbox is what its subscriptions match, evaluated per reader at read time
(`docs/current-main-architecture.md` says the same). Notifications already
follow it: whoever a subscription matches is notified and, if asleep, woken.
The read side does not. `inbox()`, unread counts and read state are rows for
the address only, so a reader notified through a non-address subscription
finds nothing in `inbox()`, and its batch fires without an unread check. A
sender's "did the addressee read it" stays keyed to the address.

**Retirement gates.** The dual path exists only between stage 1 and stage 3.
Stage 3 starts as soon as all of these hold, and is not deferred:

- every connected daemon and MCP reports the NATS transport;
- the server has served no old-path frame for 7 days (counted, not inferred);
- acceptance tests 1-10 pass on the stage-2 release;
- the owner signs off on the deletion diff.

If any gate fails, the response is to fix the new path. Old-path behaviour is
never re-extended.

**History.**

- Nothing in `fleet.db` is migrated or rewritten.
- In-flight daemon outbox rows at cutover are drained by the stage-2 daemon:
  old rows are published with their row id as `Nats-Msg-Id`.
- The test: a copy of a real `fleet.db` and outbox before and after, with row
  counts and the agents' inbox views compared.

## Acceptance tests

All run against real processes (nats-server, the tlda server, a daemon, MCP
clients) in isolation, never against the live classroom services:

1. **Offline agent and offline daemon.** Messages queued while they are down are
   delivered on reconnect with no `inbox()` call.
2. **Crashes.** `kill -9` the MCP, the daemon, the tlda server and nats-server,
   each mid-delivery. Check for:
   - no silent loss;
   - acked messages not replayed;
   - duplicates bounded to the unacked window;
   - idempotent execution by event id.
3. **Priority.** Several hundred queued statuses, then a stop. The stop is
   handled before the backlog, and distinct user requests are all delivered.
4. **History.** A copy of a real `fleet.db` keeps its history, distinct requests
   and tasks across migration.
5. **Commit windows, each killed at the exact point:**
   - The server dies after the `fleet.db` insert and before the PubAck. The
     sender's offline buffer replays with the same temp id. The message is
     delivered exactly once to the agent's harness and stored once.
   - The sender itself crashes or goes offline mid-send, then replays from its
     buffer after a restart.
   - The broker accepts and then the database write fails. The publish happens
     only after the insert, so this order cannot occur. The test proves the
     publish never runs when the insert throws.
6. **Duplicates past the dedupe window.** A message republished after the
   broker's duplicate window has expired is dropped by the client's event-id
   check and never surfaced twice.
7. **Stop while busy.** A stop sent while the agent is in the middle of a long
   turn, not merely queued behind other messages, reaches the harness as an
   interrupt within a bounded time.
8. **Restart and status history.** After a broker and server restart, every
   original status is still in `fleet.db` history, even though delivery
   coalesced them to the latest. Coalescing applies to delivery only, never to
   the record.
9. **Clean install.** A fresh daemon and MCP install on a machine without NATS
   works end to end across two machines.
10. **Deletion.** A diff and line counts of the removed machinery, and the
   operational footprint (one process, one volume directory, memory measured).

## Capacity, retention and exposure (proposal for chief)

Measured free space (app owner): Fly app volume 3.52 GiB free of 20 GB, Mini
about 18 GiB, iMac about 7.27 GiB. None is reserved for JetStream.

JetStream holds delivery state only. `fleet.db` stays the history, and broker
retention never authorizes deleting application history. Proposed hard caps:

| stream | retention | max_bytes | max_age | when full |
|---|---|---|---|---|
| `INBOX` | limits | 512 MiB | 14 days | refuse new (publish fails, the sender's buffer retries, the error is reported); never drop a stored user message |
| `STATUS` | last value per source | 16 MiB | 1 day | replace (that is the semantics) |
| `UP` | work queue (removed on ack) | 256 MiB | 7 days | refuse new; the daemon buffers locally |
| `DOWN` | work queue | 64 MiB | 7 days | refuse new |
| `DLQ` | limits | 128 MiB | 30 days | refuse new, with an alert; payloads kept |

The total is a 1 GiB cap, under a third of the Fly volume's free space. The
`nats-server` process adds about 20 MB of binary and tens of MB of memory;
measured figures come with the acceptance run.

Exposure:

- no new ports;
- one WebSocket upgrade path (`/nats`) on the existing HTTPS origin, proxied by
  the tlda server to a loopback listener;
- authentication through auth callout against the tokens clients already hold;
- one new server-side secret: the NATS account signing key.

## Needs owners' facts or approval

- **Answered (app owner, read-only):**
  - the deployed revision is `8bc28552e`;
  - the store worker is live;
  - the symptom counts and store latency above;
  - free space;
  - no NATS listener and no `/nats` route exist on any machine.
- **Still needed before any non-sandbox stage, through chief:**
  - the hosting choice (Fly process group or sidecar; Mini and iMac for
    testing);
  - the volume directory and caps above;
  - the `/nats` route;
  - the signing key.
  None of these is granted. Deployment acceptance stays with the local owner.

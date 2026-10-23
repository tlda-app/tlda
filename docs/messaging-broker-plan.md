# Replacing the fleet messaging transport with JetStream

Plan for [tlda-sandbox/tlda#17](https://github.com/tlda-sandbox/tlda/issues/17).
It covers the bounded audit, whether NATS JetStream fits, a keep/replace/delete
map, migration and rollback, and the acceptance tests. Line references are to
`e85763bf3` (sandbox `main`). Which revision is deployed has not been measured
here, and the facts about it are owned by the app owner.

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

**Is SQLite involved?** Not as contention on this path, going by this source.
This is a reading of `e85763bf3`, not a measurement of production. Whether
production shows contention needs the deployed revision and its logs, which
are listed below as needing owners' facts.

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

## Needs owners' facts or approval

- **App owner:** the deployed revision, whether the fleet-store worker is live,
  and logs for the current delivery failures, so the before/after compares like
  with like.
- **Deployment:**
  - running nats-server on the Fly machine and the Mini (process group or
    sidecar), and a JetStream directory on the existing volume;
  - the `/nats` upgrade route;
  - the NATS account signing key.
  These need the deployment owner's and the user's approval. Nothing is cut
  over without it.

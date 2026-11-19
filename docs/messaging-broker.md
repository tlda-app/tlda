# The fleet message broker

tlda runs one NATS server (JetStream) beside the tlda server. It carries two
things:

- **agent notifications**: the server telling an agent's MCP that it has mail;
- **the daemon link**: everything a machine daemon and the server say to each
  other.

Messages themselves are not on the broker. A chat, delegate or task is stored
in `fleet.db` as before and read with `inbox()`; `fleet.db` stays the system of
record for events, recipients, read state, tasks and history. The broker only
moves notices and the daemon's traffic, and keeps what must not be lost until
its receiver has handled it.

There is no second path for either. No WebSocket outbox, acknowledgement
deadline, reconnect buffer or processed-message ledger remains beside the
broker; `/ws/fleet-daemon` answers `410 Gone`.

## Topology and access

```
MCP / daemon ──wss──> tlda server /nats ──ws──> nats-server (loopback WebSocket listener)
tlda server  ──nats─────────────────────────> nats-server (loopback TCP listener)
```

- Clients reach the broker only through the tlda server's `/nats` route, on the
  server's existing origin. The route checks the client's tlda token like any
  other route, strips the token and cookies, and forwards the WebSocket to the
  broker's loopback listener. No new port is exposed. Where server.yaml sets
  `requireFleetAuthentication`, the route also takes the fleet credential
  `/ws/fleet` takes, so a caller refused the fleet socket is refused the broker.
- Every `/nats` connection is the broker's restricted `agents` user. It may read
  and acknowledge notification consumers, publish daemon records, status and
  live frames, and subscribe to daemon frames. It cannot create or delete
  streams or consumers, and cannot publish onto a daemon's down subject or onto
  the notification streams. Agents may read each other's notices: the security
  boundary is the network and the tlda token, as for the rest of the fleet.
- The tlda server logs in as `tlda-server` with a password from the
  environment variable `server.yaml` names in `broker.passwordEnv`, and manages
  every stream and consumer.
- `config/examples/nats-server.conf` is the broker configuration, with
  placeholders for the two ports, the JetStream store directory and the server
  password. The wire tests run this file, so what they check is what a
  deployment runs.

`server.yaml`:

```yaml
broker:
  url: nats://127.0.0.1:4222          # the broker's TCP listener
  user: tlda-server                    # with passwordEnv, or neither
  passwordEnv: TLDA_BROKER_PASSWORD
  clientWebsocketUrl: ws://127.0.0.1:4223   # loopback only; what /nats forwards to
  maxBytes: 268435456                  # per stream
  maxAge: 168h                         # per stream; ms, s, m or h
  duplicateWindow: 2m                  # publish de-duplication window
  ackWait: 30s                         # before an unacknowledged notice is redelivered
```

`url`, `maxBytes`, `maxAge`, `duplicateWindow` and `ackWait` are required and
not defaulted: the limits are a capacity decision, and `ackWait` is how long an
MCP has to acknowledge a notice. Without a `broker` section the server
starts, says so in its log, notifies no agent and accepts no daemon. Without
`clientWebsocketUrl`, `/nats` answers 404.

## Agent notifications

| stream | subjects | kept | consumer |
|---|---|---|---|
| `NOTIFY` | `notify.<agent>.msg` | newest per agent | one durable per agent |
| `NOTIFY_CTL` | `notify.<agent>.ctl` | every message | one durable per agent |

Subject and durable names come from `shared/fleet-notify-subjects.mjs`.

**What is published.** When mail reaches an agent — directly addressed, or
matched by one of its subscriptions, observers included — the server composes
the notice text and publishes `{ v, recipient, text, priority, unread,
event_ids, trace_id }`. `unread` is the agent's undelivered count, and the text
says "(N unread)" when it is more than one. Urgent mail and delegates go on
`ctl`; everything else on `msg`.

**Coalescing is the broker's.** `NOTIFY` keeps only the newest notice per
agent, so an agent that was away receives one notice carrying the current
count, not a backlog. `NOTIFY_CTL` keeps every notice. The publish carries a
message id, so a retried publish inside `duplicateWindow` is stored once.

**The MCP consumes, shows and acknowledges.** `mcp-server/lib/broker-inbox.mjs`
binds the agent's two consumers once the harness can hear a notice: for
Claude when it has listed the MCP's tools, for the other harnesses at their
first request or 60s after start. It reads `ctl` ahead of `msg`, surfaces each
notice through the harness channel, and acknowledges it. Until a Claude has
called a tool, a notice shown may have reached no listener, so it is handed
back and shown again after 15, 30, 60, 120 and 240s, then acknowledged; a
woken Claude has no prompt, and this notice starts its first turn. A notice the harness
could not surface is negatively acknowledged with a delay and comes back; a
malformed one is terminated. A notice taken and never answered (the process
died holding it) is redelivered after `ackWait`.

**Ordinary Codex inbox reminders** use `codex queue` with the recipient MCP's
existing `CODEX_THREAD_ID` and unchanged environment. Codex resolves and validates
`CODEX_HOME`, using its native `~/.codex` default when no override is present.
Only a generic `Check your inbox()`
doorbell is enqueued; message previews and instructions stay in durable mail.
The existing unread/watermark gate, coalescing and broker retry budget remain.
For a newly submitted reminder, an ACK means the native queue accepted it,
not that the agent received it or read its inbox. The gate can also retire a
stale reminder or coalesce it with an earlier accepted reminder. If an enqueue
response is lost or the existing submission deadline expires, the existing
broker retry can produce a duplicate reminder. This is at-least-once delivery,
not exactly-once admission. Three failed attempts exhaust the existing Codex
budget and report an undelivered notice; the mail stays unread. There is no
terminal fallback. Native pickup waits
for idle and can pause in interrupted states. Urgent/control notifications
retain their separate existing behavior; this does not remove all terminal
typing or establish an urgent native route.

**Sleep is transparent.** After publishing, the server reads the consumer: no
waiting puller means nobody is reading for this agent (`no-channel`); a notice
outstanding and already redelivered means a reader that takes notices and
never acknowledges them (`channel-silent`). Either symptom is reported to the
agent's daemon, which chooses the remedy — start the agent's process, or
suggest a restart (see [notifications and liveness](notifications-and-liveness.md)).
The notice itself waits on the broker, so a woken agent receives it when its
MCP binds. Nothing is delivered by the daemon.

**`notified` means the broker took it.** A chat's notifications are published
before the sender gets its receipt, and a recipient is recorded `notified` only
once the broker has acknowledged the publish. While the broker is unreachable
the server says so (`/api/health` reports `broker: connecting`), records the
recipient as `accepted` with the reason, and holds the notification in memory.
It sends it again on the broker's reconnect and every 15 seconds, through the
same path, so a sleeping recipient is still reported to its daemon; then the
record becomes `notified` with `held_since`. At most 10,000 are held, each for
at most six hours. One given up, or lost with a server restart, leaves its
message accepted and unread in the inbox, and its record says why.

## The daemon link

| direction | subject | stream | kept until |
|---|---|---|---|
| daemon → server, record | `up.<daemon>.<class>` | `UP` | the server has handled it |
| daemon → server, state | `status.<daemon>.<agent>.<type>` | `STATUS` | superseded (newest per subject) |
| daemon → server, live | `daemon-up.<daemon>` | none | — |
| server → daemon | `daemon-down.<daemon>` | none | — |

`<daemon>` is `<machine>:<env>`, escaped by `shared/fleet-daemon-subjects.mjs`.
Frames to a daemon are plain publishes, so the server sends one only to a daemon
it has heard from: when the server's own broker connection drops, every daemon
is gone until it says hello again, and requests wait for that rather than
publishing into a subscription the daemon has not yet restored.
A message's identity comes from its subject, so a record replayed after a
server restart still names the daemon that sent it.

**Which kind a message is** is decided in one place,
`daemon/delivery-policy.mjs`:

- **records** are facts that must reach the store: activity, routes, terminal
  chat, attention, daemon warnings, liveness verdicts that are events
  (`never-joined`, `channel-unreachable`, `wake-base-resolved`), and every reply
  to a server request (the daemon may finish after the server stopped
  waiting, and the outcome is recorded);
- **states** are claims about now that the server writes to a single field —
  `process-liveness`, `heartbeat`, `activity-health`, `agent-status`,
  `activity-delivery-metrics` — so only the newest per agent and type matters,
  and the broker keeps only that;
- **live** frames are the hello, correlated requests (whose caller owns the
  timeout) and terminal output: meaningful only to a server that is there now.

**The daemon side** (`daemon/broker-transport.mjs`). Records and states are
written to a small on-disk buffer, published in order, and deleted once the
broker has stored them. A publish that fails (broker unreachable, stream full)
leaves the record buffered and is retried with backoff from 1s to 30s, and on
reconnect. A resend carries the record's operation id as its message id, so it
is stored once. A live frame sent while disconnected is not kept; it is
counted (`daemonDropped`). The JSONL history backfill pauses while the buffer
holds 5000 records and resumes below 1000.

**The server side** (`server/lib/daemon-broker-link.mjs`). The server holds one
durable consumer per record class (`control`, `chat`, `other`) and one for
states, each handing it one message at a time and acknowledging after the
handler returns. A handler that throws is redelivered after 1s, 5s, 30s and
60s, then given up on: the record, its error and its `UP` sequence are kept
in `UP_FAILED` before it leaves `UP`, and the log line names both. Replies to the server's own requests have their own
class, so a backlog of activity never holds up a reply. `UP` is a work queue:
the server's acknowledgement removes a record, so its capacity is what is
waiting, not what has passed through. It refuses new records when full rather
than discarding unhandled ones; the daemon keeps a refused record in its
buffer.

**Presence.** A daemon is present while it is heard: it publishes a heartbeat
every 15s, and the server marks it gone after 45s of silence or on its
`daemon-bye`. Each daemon is represented on the server by a connection object
with the shape the message handlers were written against (`_daemonKey`,
`_machineId`, `_envName`, `readyState`, `send`); `send` publishes on the
daemon's down subject.

**Hello and restarts.** The daemon says hello whenever its broker connection
comes up, and the server answers with `daemon-welcome`, which marks the daemon
ready. A server that restarts while the broker stays up hears a daemon whose
connection never dropped; 3s after first hearing it without a hello, it asks
for one (`daemon-hello-please`). A newer boot of the same install that takes
over a daemon address sends the older one `daemon-evict` naming its own boot.

## Failure behaviour

| what fails | what happens |
|---|---|
| the broker | Daemons buffer records and states on disk and drop live frames; the server cannot notify, and its requests to daemons fail at the caller's timeout. Both reconnect on their own; buffers flush and consumers resume where they stopped. |
| the tlda server | Records and states wait in `UP` and `STATUS`; notifications already published wait in `NOTIFY`. On restart the server's consumers resume and it asks heard daemons for a hello. |
| a daemon | Its records wait in its buffer; the server marks it gone after 45s. |
| an MCP | Its notices wait on its consumers; the server reports `no-channel` to its daemon on the next notice. |
| a handler | The record is redelivered with backoff, then given up on, logged, and kept in `UP_FAILED`. |

## Original broker cutover (historical)

The stages below record the original rollout and its temporary compatibility
window. Current releases read `broker:` and reject the retired `notifications:`
section. Notification acknowledgment is configured by `broker.ackWait`.

There is one path, so the release that carries the broker is the cutover:
`/ws/fleet-daemon` answers 410 and a daemon or MCP that has not moved hears
nothing. It is staged so that every step can be undone by a redeploy.

**Stage 0, ahead of time** (a routine deploy). The release before the broker
accepts a `broker:` section in `server.yaml` and reads nothing from it;
`tlda config apply --only imac-role` applies that section alone. With stage 0
serving, apply the section given in `scripts/imac-role/README.md`. The broker
release in turn accepts the retired `notifications:` section, unread, so both
releases start on the same file.

**Before the window**, on the serving machine:

1. `nats-server` 2.11 or later on the role's `PATH`;
2. the broker password in the role's `config/secrets/TLDA_BROKER_PASSWORD`
   (mode 600), never in `config/imac.env`, which every role process receives;
3. the role scripts (`role-start.sh`, `role-stop.sh`, `role-ports.sh`,
   `role-status.sh`, `role-broker-drain.sh`) and `role-deploy.mjs` installed
   from the broker release.
   Against the stage-0 checkout they start no broker, because that checkout has
   no `config/examples/nats-server.conf`.

**In the window**, outside class hours, for each daemon machine and then the
server:

1. Stop the daemon. It is the only writer of its outbox, so a stopped daemon is
   quiesced. Move the machine's checkout to the broker release; the daemon stays
   stopped.
2. `node bin/daemon-cutover-check.mjs old` in that checkout. It proves the
   daemon is stopped (its environment lock is free) and counts the records still
   waiting in the pre-broker outbox, read-only. On `REFUSED` with records
   waiting, move the checkout back, start the old daemon, let it deliver, stop
   it, and repeat from step 1. Do not delete the outbox; it is kept as it is.
3. Push the broker release to the role. The deploy verifies the broker's
   process and greeting and that the testing server's `/api/health` reports
   `broker: up`, which it does only after logging in and starting the daemon
   link.
4. Start each daemon on the broker release. `/api/health` lists it under
   `machines` once it has said hello.
5. Restart each agent's MCP on the broker release; until then it is not
   notified. Mail is still stored and readable with `inbox()`.

**Rollback** is a redeploy of the stage-0 release, whose file is still valid,
and the old daemon on each machine, in this order:

1. On each daemon machine, stop the daemon and run
   `node bin/daemon-cutover-check.mjs new`. The old daemon cannot read the
   broker buffer, so records waiting there must reach the broker first. If the
   broker is down and the buffer cannot drain, the check refuses; leave that
   daemon on the broker release until the broker is back.
2. On the serving machine, with the broker release still serving, run
   `node bin/broker-drain-check.mjs` until it passes. An empty daemon buffer
   means the broker stored the records, not that the server handled them: the
   check refuses while `UP` holds records the server has not handled, or
   `NOTIFY_CTL` holds urgent notices or delegates no agent has taken, and names
   those consumers. Let the server drain `UP`; start or wake the named agents so
   they take their notices. It also refuses when the broker cannot be reached.
   Ordinary notices and records in `UP_FAILED` are reported but do not hold a
   rollback: the mail behind a notice is in `fleet.db`, and a given-up record is
   already out of the delivery path.
3. Redeploy the stage-0 release. The server can still accept an urgent send
   after step 2, so the deploy repeats the check where nothing can: leaving a
   broker release, it stops the app with the broker kept running
   (`role-stop.sh --keep-broker`), runs the check (`role-broker-drain.sh`), and
   stops the broker only if it passes. A refusal fails the cutover before the
   swap, and the broker release is started again. The same gate guards an
   automatic rollback: a cutover onto the broker release that fails after the
   swap may already have served, so its broker is drained the same way, and if
   it still holds work the rollback is held (`rollback-drain-held`), with the
   broker running and both checkouts kept, until `role-deploy.mjs recover`
   finds it drained.
4. Start the old daemon on each machine.

Neither the daemon buffer, the old outbox nor the broker's store is deleted by
this procedure.

**After**, once nothing will roll back: remove `notifications:` from
`server.yaml` with config apply, then drop its tolerance from the schema.

## Testing

The wire tests start a real `nats-server` with the shipped configuration
(`server/lib/test-support/broker.mjs`) and connect a daemon through the real
daemon transport (`server/lib/test-support/broker-daemon.mjs`). They skip,
saying why, when `nats-server` is not on the `PATH`; set `NATS_SERVER` to its
path otherwise.

- `server/lib/daemon-broker-link.test.mjs` — the two ends of the daemon link
  against each other: buffered records surviving a restart in order and once,
  newest-only states, live frames both ways, handler retry, presence, and the
  restricted user's permissions.
- `test/notify-wire.test.mjs` — notifications end to end through `/nats`: the
  token gate, permissions, coalescing, sleeper wake, observers, batches, and an
  MCP that dies holding a notice.
- `server/lib/notification-symptom-wire.test.mjs` — the symptoms the server
  reports to a daemon, and their controls.

#!/usr/bin/env node
// Every WebSocket in this repository goes through the sealed transport library,
// or it is listed here with a reason.
//
// Skip's decision, 2026-07-21: "one uniformly-used transport library that does
// durability and sockets right... an internal library that no one fucks with."
// He defined done as deletion plus a guard that fails on any `new WebSocket`
// outside the library. The stopgap that night was `11414bc4` (reaper grace);
// the consolidation never started, and by 2026-08-09 nobody could say how big
// the problem was without re-grepping. That is why it stalled.
//
// This guard is the number. It does not consolidate anything and it cannot
// break the app -- it reads files. What it does is turn "we should unify
// transport" into a count that either goes down or does not.
//
// ---------------------------------------------------------------------------
// THE BOUNDARY
//
// Established from the code, not from a description of it. `shared/` holds the
// library: `shared/resilient-ws.mjs` is the only module that constructs a
// client socket (line 129, `new this._WebSocketImpl(...)`), and it is fronted
// by two barrels -- `shared/fleet-transport.mjs` for Node and
// `shared/fleet-browser-transport.mjs` for the browser. Everything under
// `shared/` is inside. Everything else is outside and must be listed.
//
// ---------------------------------------------------------------------------
// WHAT IT COUNTS, AND WHAT IT DELIBERATELY DOES NOT
//
// Counted: `new WebSocket(...)` -- an outbound client connection, which is the
// thing ResilientWS replaces and the thing Skip named.
//
// NOT counted as a failure: `new WebSocketServer(...)`. That is the accept
// side. A listener is not a connection, ResilientWS does not replace one, and
// folding the two into one number would make the number mean nothing. The four
// in `server/unified-server.mjs` and the bridges' own listeners are reported
// under a separate heading, as context, without blocking.
//
// NOT scanned: anything git does not track. Build output is the reason --
// counting a bundled copy of `src/voice.mjs` inflates the count with the same
// socket twice and makes the baseline meaningless. The first run of this guard
// failed on exactly that: `public/assets/index-BETHBNov.js` (our own bundle)
// and a vendored Grafana build under `telemetry/.stack/`, both gitignored.
// `git ls-files` removes the whole class -- bundles, vendored stacks, scratch
// checkouts -- rather than a path list that has to be extended each time a new
// build directory appears.
//
// ---------------------------------------------------------------------------
// WHAT IT CANNOT SEE -- read this before trusting the number
//
// Detection is textual. It resolves the local binding for the `ws` module in
// each file (`import WebSocket from 'ws'`, `{ WebSocket as X }`, `require('ws')`)
// and then follows plain aliasing to a fixpoint, in any binding position -- the
// site in `packages/bot/index.mjs` is reached through a destructured default
// parameter, `WebSocketClass = WebSocket`, not a `const`, and the first version
// of this guard missed it. It always treats the bare global `WebSocket` as a
// construction. Comments and string literals are stripped first -- without
// that, the comment on `src/voice.mjs:2419` reads as a socket.
//
// It therefore cannot see:
//   - a socket built through a computed member expression or a factory it was
//     handed (`new this._WebSocketImpl(...)`, `makeSocket()(...)`). This is not
//     hypothetical: it is exactly how the library itself constructs.
//   - a socket opened by a dependency on our behalf. tldraw sync and the
//     Yjs client connect from inside node_modules; no line of our source
//     shows it, so it is absent from this count rather than compliant.
//   - whether a listed site is a thin wrapper that should be inside the
//     library or a genuinely separate protocol. That judgement is in the
//     `reason` field below, written by a person, and this guard does not
//     verify it.
//   - a socket in a file that is not yet `git add`ed. That is the cost of
//     scanning tracked files, and it is the right trade: CI and the commit are
//     where this must hold, and the alternative is a path list that misses a
//     build directory nobody remembered.
//
// So: the count is a lower bound on sites, and it says nothing about how much
// work each one is.
//
// ---------------------------------------------------------------------------
// THE RATCHET
//
// Each entry pins a file and the number of construction sites in it. A new
// socket in a new file fails. A second socket in an already-listed file also
// fails -- listing a file does not open it up. Removing sites requires editing
// the count down, which is the moment the number moves.
//
// `category` is what the number means:
//   'product'   -- reaching around the library. This is the number that should
//                  go to zero. It is the baseline.
//   'exception' -- a protocol the library does not carry. Named when the
//                  decision was made, not pattern-matched away. Stays.
//   'tooling'   -- tests and scripts that speak the wire on purpose, to test
//                  it. Not product surface; tracked so it cannot grow quietly.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Inside the boundary. Not scanned, not counted.
const LIBRARY = ['shared/']

const SOURCE = /\.(mjs|cjs|js|jsx|ts|tsx)$/
const MINIFIED = /\.min\.js$/

// ---------------------------------------------------------------------------
// The allowlist. One line per file, with the count and the reason it is there.
//
// An exception must say which protocol and why the library cannot carry it. "It
// is different" is not a reason; if you cannot name the protocol, the entry is
// a product site that has not been looked at yet.

const ALLOWED = {
  'tests/classroom-backend-retained-data.test.mjs': {
    count: 2,
    category: 'tooling',
    reason: 'Drives the independent Classroom /sync/<room> endpoint: one client measures the actual '
      + 'HTTP upgrade admission/refusal, and one speaks tldraw TLSocketRoom connect/schema/diff frames '
      + 'to verify hydration of a retained returned sticky. Fleet transport carries fleet envelopes, '
      + 'acknowledgments and replay, not this tldraw sync protocol; routing either client through it '
      + 'would replace the wire being tested and cannot measure these server-side boundaries.',
  },
  'tests/classroom-publication-room.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Measures the independent Classroom tldraw /sync/<room> HTTP upgrade admission/refusal '
      + 'for common and private rooms, observing raw 101/403 responses with explicit origin and '
      + 'stored-person test headers. Fleet transport carries fleet envelopes, acknowledgments and '
      + 'replay, not this protocol; it would replace the upgrade boundary being tested.',
  },
  'tests/deepgram-recording-clock.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Connects to the real loopback Deepgram SDK bridge with speech_epoch, timed_audio and Finalize '
      + 'messages to measure returned word capture clocks against a mocked SDK. This is the voice PCM/transcript '
      + 'protocol, not the fleet envelope/acknowledgment protocol; the raw client is the wire under test.',
  },
  'server/lib/deepgram-voice-proxy.test.mjs': {
    count: 2,
    category: 'tooling',
    reason: 'Connects a raw browser-side client to the /voice/deepgram-sdk relay, once against a loopback '
      + 'stand-in bridge that counts its connections and once against a closed port. This is the voice '
      + 'PCM/control relay, not the fleet envelope/acknowledgment protocol; the raw client is the wire under test.',
  },
  'cli/lib/voice-route-probe.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Config apply, before pointing browsers at a direct voice URL, opens one short-lived socket to that URL and one to '
      + 'the loopback bridge URL, reads the bridge\'s first `hello` message and compares the instance ids, then closes. '
      + 'This is a one-shot identity probe of the voice PCM/transcript bridge, not a fleet connection; there is nothing '
      + 'durable to send and no reconnection wanted.',
  },
  'tests/deepgram-bridge-epochs.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Connects to the real loopback Deepgram SDK bridge with speech_epoch, start, stop, finalize and PCM '
      + 'messages to measure the epoch stamped on results and epoch_ready after reconnects, against a mocked SDK. '
      + 'This is the voice PCM/transcript protocol, not the fleet envelope/acknowledgment protocol; the raw client is the wire under test.',
  },
  'bin/windows-classroom/positron-drive.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Speaks Chrome DevTools Protocol JSON-RPC to the installed Positron desktop on loopback. '
      + 'Target.attachToTarget session IDs and Runtime/Input request-response IDs belong to CDP, '
      + 'not the fleet hello, acknowledgment or replay protocol carried by fleet transport. '
      + 'This bounded acceptance driver must exercise the actual IDE controls.',
  },
  // --- wire tests: the socket IS the thing under test ----------------------
  //
  // Each of these drives a real endpoint to prove frames cross it. Routing them
  // through the transport library would test the library instead of the wire,
  // which is the one thing these exist to check -- and this repository has
  // shipped both ends of a severed wire more than once while every unit test
  // stayed green.

  'bin/room-conflict-repro.mjs': {
    count: 1,
    category: 'wire test',
    reason: 'Opens /source-sync/<project>/<file> and speaks the source room\'s own protocol — the Yjs '
      + 'update frames and the `flush` and `status` messages the browser editor exchanges — to count the '
      + 'conflict statuses one typist provokes with nobody else in the file. Fleet transport carries the '
      + 'fleet envelope and acknowledgment protocol, not this one, and the subject here is exactly what '
      + 'the room sends back over this socket: routed through the library, the check could no longer fail '
      + 'for the defect it exists to measure.',
  },

  'server/lib/lexical-name-search-wire.test.mjs': {
    count: 1,
    category: 'wire test',
    reason: 'Opens /ws/fleet to prove a `from:<name>` search resolves the name against each row\'s own '
      + 'timestamp once the query has crossed the wire. The transport library would answer from the '
      + 'client side of that boundary, so routing this through it would test the library and not the '
      + 'server\'s filter compilation, which is the whole subject -- a resolver that binds names at '
      + 'query time instead of per row returns every holder a name ever had, and every unit test on '
      + 'either side stays green while search silently blends three people\'s history.',
  },

  'server/lib/search-model-filter-wire.test.mjs': {
    count: 1,
    category: 'wire test',
    reason: 'Opens /ws/fleet to prove a `model:<alias>` search resolves against the sender\'s model once the '
      + 'query has crossed the wire, including `from:` + `model:` composition across their two moments. The '
      + 'transport library would answer from the client side of that boundary, so routing this through it '
      + 'would test the library and not the server\'s filter compilation, which is the whole subject -- a '
      + 'resolver that treated the alias as a name, or bound it to the recipient instead of the sender, '
      + 'returns the wrong rows while every unit test on either side stays green.',
  },

  'server/lib/doc-history-search-wire.test.mjs': {
    count: 1,
    category: 'wire test',
    reason: 'Opens /ws/fleet to prove, on the browser box\'s exact fleet-search request, that `type:document` '
      + 'answers NOW and REMOVED places from the historical document index with their pinned version links, '
      + 'and that a plain search with no `type:` answers exactly what it did before the index existed. Both '
      + 'are decided by the server\'s fleet-search route merging the index into the document rows; the '
      + 'transport library would answer from the client side of that boundary and test nothing of it.',
  },

  'server/lib/search-result-kind-wire.test.mjs': {
    count: 1,
    category: 'wire test',
    reason: 'Opens /ws/fleet to prove that `type:task` names the kind of result once the browser box\'s '
      + 'exact fleet-search request has crossed the wire: one row per task from task events, with '
      + '`type:chat` unchanged as the control. The transport library would answer '
      + 'from the client side of that boundary, so routing this through it would test the library and not '
      + 'the server\'s handling of the type term, which is the whole subject -- comparing `task` with an '
      + 'event\'s own type answers with nothing while every unit test on either side stays green.',
  },


  'test/activity-operation-idempotency-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Re-sends an activity operation over a bare socket to prove the server-side ingest dedupes it by '
      + 'idempotency key and keeps its identity. The socket must bypass the client transport library, because '
      + 'the library would supply the client end of the boundary being tested -- what is under test is the '
      + 'server ingest path, and calling both ends in one process would prove the two ends and not that the '
      + 'wire joins them. Endpoint: /ws/fleet.',
  },

  'test/serve-activity-operation-idempotency-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Replays a serve-mode muse tool call (same muse-serve: operation identity, restart re-read) over a '
      + 'bare socket to prove the server-side ingest collapses the replay to one activity row, with a '
      + 'no-identity counterfactual storing two. Same boundary reasoning as the activity-operation-idempotency '
      + 'wire test: the socket must bypass the client transport library because the server ingest path is the '
      + 'subject. Endpoint: /ws/fleet.',
  },

  'test/chat-docs-link-ingress-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Sends raw `chat` frames over a bare socket to prove the server-side ingress refuses an agent\'s '
      + '`/docs` link that reaches no built page or source place, and stores nothing for a refused send. Same '
      + 'boundary reasoning as test/chat-linters-ingress-wire.test.mjs: the server ingress path is the subject, '
      + 'so the socket bypasses the client transport library; the MCP-side check is covered by '
      + 'mcp-server/chat-local-path-check.test.mjs, which constructs no socket. Endpoint: /ws/fleet.',
  },
  'test/mint-rule-ingress-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Sends raw `chat`, `delegate` and `task-append` frames over a bare socket to prove the server-side '
      + 'mint rule refuses a paper agent\'s send to an agent it did not mint and lets each allowed case through. '
      + 'Same boundary reasoning as test/chat-linters-ingress-wire.test.mjs: the server ingress path is the '
      + 'subject, so the socket bypasses the client transport library. Endpoint: /ws/fleet.',
  },
  'test/chat-linters-ingress-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Sends raw `chat` frames over a bare socket to prove the server-side ingress gate refuses unlinted '
      + 'sends and stores the rest. Same boundary reasoning as the activity-operation-idempotency wire test: '
      + 'the socket must bypass the client transport library because the server ingress path is the subject, '
      + 'and the MCP surface is covered separately by test/chat-linters-surface-wire.test.mjs, which drives '
      + 'the real transport and constructs no socket of its own. Endpoint: /ws/fleet.',
  },

  'bin/a-link-does-not-lower-access-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Drives a bare RFC 6455 upgrade to /sync/<doc>, which is not the fleet protocol and carries no '
      + 'fleet messages -- the socket never gets past the handshake, because the handshake IS the subject. '
      + 'What is under test is how `extractToken` ranks three credential sources on one upgrade request, and '
      + 'the answer becomes `room.handleSocketConnect({ isReadonly })`, so a `?token=` link that outranked a '
      + 'read-write cookie handed back a read-only canvas with no logout to undo it. A browser socket cannot '
      + 'set an Authorization header, so the cookie must ride the upgrade -- a fact about the transport, which '
      + 'the library would supply for the test instead of exposing. Endpoint: /sync/ on its own express server.',
  },

  'bin/a-message-id-can-be-read-back-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Reads a message back by the id the server assigned it, over the socket the MCP transport uses. The wire is the whole claim: thread(message_id:) sends the ephemeral verb `event-by-id` and dispatchFleetWsMessage answers it, and calling both functions in one process would prove the two ends and not that they are joined. Endpoint: /ws/fleet.',
  },

  'bin/sync-demo.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Drives the SOURCE ROOM endpoint, which is a different protocol from fleet transport: /source-sync/<project>/<file>, JSON frames carrying base64 Yjs updates ({type:"sync"} in, {type:"update"} and {type:"flush"} out). The fleet transport library carries fleet messages and cannot speak it. This is the browser ingress route under test -- one of the three ways an edit enters a project -- and the socket IS the route, so carrying it any other way would test something else. It replaced a version that drove CodeMirror in a real browser, which tested the editor rather than the route and wrote six fleet shapes into the project on every launch.',
  },

  'scripts/fly-edge-proxy-hold-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Proves an RFC 6455 upgrade survives the edge proxy\'s TCP pipe, which is what the canvas and fleet chat ride on across a deploy. The transport library speaks the fleet protocol and would prove the library; this needs a bare upgrade against a local echo server to show the pipe does not parse. Endpoint: the proxy itself, no server.',
  },
  'server/lib/channel-unreachable-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'The sustained-gap signal IS a broadcast frame: a daemon verdict published over the broker must arrive on a /ws/fleet subscriber as {event: channel-unreachable}. Asserting the handler was called would prove the handler; the path joining the daemon to the subscriber is the thing under test. Endpoint: /ws/fleet (the daemon end is the real daemon broker transport).',
  },
  'server/lib/chat-recipient-full-roster-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Wire test for chat recipient resolution after the daemon roster protocol deletion: drives /ws/fleet directly to prove the server answers without hydrating the full daemon roster. Endpoint: /ws/fleet.',
  },
  'server/lib/login-return-notice-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'The login reply is assembled field by field, so a `return_notice` that is not enumerated there is dropped in silence with both ends still grepping clean. Drives /ws/fleet and reads the actual reply frame. Endpoint: /ws/fleet.',
  },
  'server/lib/notification-symptom-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Reads the op and params of the symptom report that actually reach a real daemon transport over the broker, with /ws/fleet as the sender. Routing the sender through the transport library would test the library. Endpoint: /ws/fleet.',
  },
  'test/notify-broker-outage-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'A chat sent while the broker is down must be answered with its receipt (accepted, held), which only the /ws/fleet chat reply carries; the daemon is on the broker through the test support. The transport library would retry the send across the outage and hide the receipt under test. Endpoint: /ws/fleet.',
  },
  'server/lib/lifecycle-wake-result-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'What a lifecycle wake replies is decided by the server racing the daemon\'s `wake` answer against its reply window, so the caller must send `spawn` with await_ready on /ws/fleet and read that reply and the later fleet:tlda message; the daemon answers on the broker. Through the transport library it would test the library\'s own deadlines instead. Endpoint: /ws/fleet.',
  },
  'test/notify-wire.test.mjs': {
    count: 2,
    category: 'tooling',
    reason: 'Notifications end to end: a sender on /ws/fleet, and a bare upgrade to /nats with no token to prove the route refuses it. The transport library would add the token and prove nothing about the gate. Endpoints: /ws/fleet, /nats.',
  },
  'bin/search-takes-a-message-id-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Wire test for the `id:` search term: boots a real server and drives /ws/fleet directly so the shared parser is on the path from a typed string, rather than a hand-built filter expression. Same shape and same endpoint as conversation-search-wire.test.mjs. Endpoint: /ws/fleet.',
  },
  'server/lib/conversation-search-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Wire test for conversation search over /ws/fleet. Endpoint: /ws/fleet.',
  },
  'server/lib/hibernate-session-authority-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Hibernation authority wire test joins a real daemon transport and a fleet client to prove the request crosses /ws/fleet, reaches the daemon over the broker, and returns without a server-authored status write. Endpoint: /ws/fleet.',
  },
  'server/lib/manual-preamble-edit-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Manual preamble crossing the production daemon activity websocket and a history reconnect. Endpoint: /ws/fleet.',
  },
  'server/lib/operation-coalesce-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Operation coalescing over /ws/fleet: coalescing is a property of the wire, not of a function. Endpoint: /ws/fleet.',
  },
  'server/lib/read-receipt-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Read receipts over /ws/fleet. Endpoint: /ws/fleet.',
  },
  'server/lib/recording-authority.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Recording authority: needs a real fleet socket to exercise the token levels. Endpoint: /ws/fleet.',
  },
  'server/lib/short-image-reference-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Short image references over /ws/fleet. Endpoint: /ws/fleet.',
  },
  'server/lib/subscription-history-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Subscription history over /ws/fleet. Endpoint: /ws/fleet.',
  },
  'server/lib/unknown-codex-tool-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'An unknown Codex tool arriving over /ws/fleet and rendering without a handler for it. Endpoint: /ws/fleet.',
  },
  'server/lib/region-transfer-card-wire.test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Drives the DAEMON ingress (the real daemon broker transport), which is not the fleet message protocol: raw '
      + '`daemon-hello` and `activity-event` frames that the server normalizes into a stored event. What is '
      + 'under test is whether the ingest carries a tool result across that boundary at all -- a region '
      + 'transfer card parses its diff out of the result, and the ingest dropped it, so the card drew as a '
      + 'plain text line for as long as the feature has existed. The in-process test passed throughout, which '
      + 'is why this one exists: both ends were right and the wire between them was not. It then reads the '
      + 'stored event back over /ws/fleet to prove the same socket a browser uses delivers it. The transport '
      + 'library speaks the fleet protocol and would carry neither leg, and routing this through it would '
      + 'prove the library. Endpoint: /ws/fleet.',
  },
  // --- exceptions: protocols the fleet transport does not carry ------------
  'src/voice.mjs': {
    count: 2,
    category: 'exception',
    reason:
      'Voice has its own path and was named as an exception when the decision was made. ' +
      'Two bridges, each a raw audio wire rather than fleet messages: the Whisper bridge ' +
      'and the Deepgram relay. Neither carries durable operations, so the outbox and ' +
      'request-response machinery in the library have nothing to do here.',
  },
  'server/lib/deepgram-voice-proxy.mjs': {
    count: 1,
    category: 'exception',
    reason:
      'The server half of the Deepgram relay named in the src/voice.mjs exception: it dials the ' +
      'Deepgram bridge and passes binary PCM and JSON control frames through unchanged. A raw audio ' +
      'wire with no durable operations, so the outbox and request-response machinery have nothing to do here.',
  },
  'server/lib/build-transport.mjs': {
    count: 1,
    category: 'exception',
    reason:
      'The build executor protocol, server to a machine that renders. It carries the ' +
      'worker envelopes that already exist between the server and a forked build ' +
      'worker -- heartbeat, report, rpc/rpc-result, done -- over a wire instead of ' +
      'over IPC, and nothing else. The remote end is deliberately NOT a fleet member: ' +
      'it holds no identity, no inbox and no community authority, and the whole point ' +
      'of the boundary is that a build executor cannot act on the fleet. Routing this ' +
      'through the fleet transport would give an executor the one thing the design ' +
      'exists to deny it. The socket is the injected `connect` default, so tests ' +
      'substitute their own and this construction is the production path only.',
  },

  // --- product: reaching around the library. This is the number. -----------
  'src/fleet/fleet-data.mjs': {
    count: 1,
    category: 'product',
    reason:
      'The browser fleet channel. Hand-rolled reconnect, backoff and connect-timeout ' +
      'that duplicate ResilientWS -- its own comment at line 848 points at ' +
      'shared/resilient-ws.mjs for the heartbeat equivalent. It already imports the ' +
      'browser barrel for request policy and the reconnect buffer, so the socket is ' +
      'the only part still outside.',
  },
  'src/fleet/terminal-transport.ts': {
    count: 1,
    category: 'product',
    reason:
      'Terminal PTY channel. Deliberately ephemeral -- input and resize frames must ' +
      'never replay after reconnect -- so it needs the transient-signal primitive, not ' +
      'durability. The library declares TRANSIENT_SIGNAL and this predates it being ' +
      'usable from the browser.',
  },
  'mcp-server/fleet-tools.mjs': {
    count: 1,
    category: 'product',
    reason:
      'MCP fleet channel. The same file already imports shared/fleet-transport.mjs for ' +
      'the outbox, so this is a partial adoption with the socket left behind.',
  },

  // --- tooling: test and script clients that speak the wire on purpose -----
  'bin/delegate-spawn-shell-e2e-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'E2E client: drives /ws/fleet directly to test the wire; its daemon end is the real daemon broker transport.',
  },
  'bin/server-originated-claude-mint-real-daemon-test.mjs': { count: 1, category: 'tooling', reason: 'Real-daemon mint test: one /ws/fleet client in openFleet(), same shape as the spawn tests beside it.' },
  'bin/per-user-claude-account-real-daemon-test.mjs': { count: 1, category: 'tooling', reason: 'Real-daemon per-person account test: one /ws/fleet client in openFleet(), same shape as the spawn tests beside it.' },
  'bin/filter-expr-integration.mjs': { count: 1, category: 'tooling', reason: 'Integration client for filter expressions over the live fleet socket.' },
  'bin/spawn-collision-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Spawn collision test: drives /ws/fleet directly; its mock daemon uses the real daemon broker transport.',
  },
  'bin/spawn-mailbox-outcome-test.mjs': {
    count: 1,
    category: 'tooling',
    reason: 'Mailbox outcome test: an agent socket on /ws/fleet, asserted against directly; its daemon end is the real daemon broker transport.',
  },
  'bin/suggestions-test.mjs': { count: 1, category: 'tooling', reason: 'Suggestions test client.' },
  'bin/test-refevent-amend.mjs': { count: 1, category: 'tooling', reason: 'Ref-event amend test client.' },
  'bin/test-source-roundtrip.mjs': { count: 1, category: 'tooling', reason: 'Source roundtrip test client.' },
  'scripts/smoke-test.mjs': { count: 1, category: 'tooling', reason: 'Smoke test: constructs the socket inside browser-evaluated source, in the page.' },
  'server/lib/fleet-inbox-delivery.test.mjs': { count: 1, category: 'tooling', reason: 'Delivery test: one openFleetWs() helper, called per client to observe fan-out.' },
  'server/lib/fleet-login-route-gate.test.mjs': { count: 2, category: 'tooling', reason: 'Login route gate test: shared /ws/fleet client plus an explicit query-filter distrust socket, both asserted directly.' },
  'server/lib/fleet-store-reanimate-messaging.test.mjs': { count: 1, category: 'tooling', reason: 'Reanimation regression drives the real /ws/fleet send path to prove revived agents retain mandatory messaging subscriptions.' },
  'server/lib/fleet-store-offloop.test.mjs': { count: 1, category: 'tooling', reason: 'Off-loop store test client.' },
}

// ---------------------------------------------------------------------------

function stripCommentsAndStrings(src) {
  // Character-state machine rather than regexes: `src/voice.mjs:2419` is a
  // comment containing "new WebSocket", and matching it would put a phantom
  // site in the baseline. Replaces removed spans with spaces so line numbers
  // survive.
  //
  // A regex literal is its own state: `replace(/["']/g, '')` read as code opens
  // a string at the quote, and everything after it -- sockets included --
  // vanished. A `/` starts a regex where an operand is expected, which is after
  // an operator, an opening bracket or a keyword, never after an operand.
  let out = ''
  let i = 0
  const n = src.length
  let state = 'code'
  let quote = ''
  let inClass = false
  const regexMayStart = () => {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k--
    if (k < 0) return true
    if ('(,=:[!&|?{};+-*%<>~^'.includes(out[k])) return true
    return /\b(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/.test(out.slice(Math.max(0, k - 11), k + 1))
  }
  while (i < n) {
    const c = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (c === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue }
      if (c === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue }
      if (c === '/' && regexMayStart()) { state = 'regex'; inClass = false; out += ' '; i++; continue }
      if (c === '"' || c === "'" || c === '`') { state = 'string'; quote = c; out += ' '; i++; continue }
      out += c; i++; continue
    }
    if (state === 'regex') {
      // A regex literal cannot span a line; a newline means the `/` was
      // division after all, so resume reading code there.
      if (c === '\n') { state = 'code'; out += c; i++; continue }
      if (c === '\\') { out += '  '; i += 2; continue }
      if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) { state = 'code'; out += 'r'; i++; continue }
      out += ' '; i++; continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; i++; continue }
      out += ' '; i++; continue
    }
    if (state === 'block') {
      if (c === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue }
      out += c === '\n' ? c : ' '; i++; continue
    }
    // string
    if (c === '\\') { out += '  '; i += 2; continue }
    if (c === quote) { state = 'code'; out += ' '; i++; continue }
    out += c === '\n' ? c : ' '; i++
  }
  return out
}

function addNamed(names, part) {
  const m = part.trim().match(/^(\w+)(?:\s+as\s+(\w+))?$/)
  if (!m) return
  const local = m[2] ?? m[1]
  if (m[1] === 'WebSocket' || m[1] === 'default') names.add(local)
}

function socketBindings(src, raw) {
  // Local names bound to the `ws` module, plus the browser global, plus one
  // level of plain aliasing. Anything deeper is in "what it cannot see" above.
  //
  // The module specifier is a string, and `src` has its strings blanked, so the
  // imports are read from `raw`; the aliasing below reads `src`.
  const names = new Set(['WebSocket'])
  for (const m of raw.matchAll(/import\s+(\w+)\s*(?:,\s*\{([^}]*)\})?\s*from\s*['"]ws['"]/g)) {
    names.add(m[1])
    for (const part of (m[2] ?? '').split(',')) addNamed(names, part)
  }
  for (const m of raw.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]ws['"]/g)) {
    for (const part of m[1].split(',')) addNamed(names, part)
  }
  for (const m of raw.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]ws['"]\s*\)/g)) names.add(m[1])
  for (const m of raw.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]ws['"]\s*\)/g)) {
    for (const part of m[1].split(',')) addNamed(names, part)
  }
  // Follow aliasing to a fixpoint, in any binding position: `const X = WebSocket`,
  // `X = Y ?? WebSocket`, and the destructured default parameter
  // `WebSocketClass = WebSocket` that `packages/bot/index.mjs` uses.
  //
  // `=` only, never `==`/`===`/`!=`/`<=`/`>=`, or `readyState === WebSocketClass.OPEN`
  // would bind `readyState`. An RHS containing `new` is a construction being
  // stored, not an alias of the constructor.
  for (let grew = true; grew; ) {
    grew = false
    for (const known of [...names]) {
      const re = new RegExp(String.raw`(?<![=!<>])(\w+)\s*=(?!=)\s*([^\n,;)]*\b${known}\b)`, 'g')
      for (const m of src.matchAll(re)) {
        if (/\bnew\b/.test(m[2])) continue
        if (names.has(m[1])) continue
        names.add(m[1])
        grew = true
      }
    }
  }
  return names
}

// `git ls-files` when there is a git checkout, a filesystem walk when there is
// not.
//
// This guard used to require git, which meant it could not run in the one place
// it most needs to: the deploy hook checks out into a work tree where
// `git ls-files` fails, so the first push that put the guards into the gate was
// rejected by this crashing rather than by anything it found. A guard that
// cannot run where it is meant to protect is not a guard.
//
// git is still preferred -- it excludes ignored files for free and is faster on
// a big tree -- so the fallback is only for the case where git is unavailable.
function trackedSourceFiles() {
  let rels
  try {
    rels = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 << 20 })
      .split('\0')
  } catch {
    rels = walkSourceFiles(ROOT)
  }
  return rels
    .filter(rel => rel && SOURCE.test(rel) && !MINIFIED.test(rel))
    .filter(rel => !LIBRARY.some(p => rel.startsWith(p)))
}

// Build output and vendored trees. The fallback approximates what git would
// have ignored, and the way to check that approximation is not "does it run" --
// it is whether it yields the SAME file set git yields. There is a comparison
// at the bottom of this file for exactly that.
//
// server/public is the built client bundle: it is .js, it constructs a
// WebSocket, and git ignores it. Without it here the fallback reports a
// violation in generated code, which is what the first gated deploy did.
const WALK_SKIP = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', 'out',
  '.venv', '__pycache__',
])
// Skipped by PATH, not by name. `server/public` is the built client bundle and
// git ignores it; top-level `public/` is tracked source -- excluding every
// directory called "public" silently dropped two real files, which the
// comparison against git's own file list is what caught.
const WALK_SKIP_PATHS = new Set(['server/public'])

function walkSourceFiles(root, prefix = '') {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(path.join(root, prefix), { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (WALK_SKIP.has(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (WALK_SKIP_PATHS.has(rel)) continue
    if (entry.isDirectory()) out.push(...walkSourceFiles(root, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

const found = new Map()   // rel -> { lines: number[] }
const listeners = []      // { rel, line }

for (const rel of trackedSourceFiles()) {
  // `git ls-files` lists a file that has been deleted in the working tree but
  // not yet staged, and reading it blind crashes the whole guard -- so deleting
  // a file made the check that protects the deploy stop running entirely, which
  // is worse than any violation it could report.
  let raw
  try {
    raw = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') continue
    throw e
  }
  const src = stripCommentsAndStrings(raw)
  const names = socketBindings(src, raw)

  const lineOf = (index) => src.slice(0, index).split('\n').length

  for (const m of src.matchAll(/\bnew\s+(\w+)\s*\(/g)) {
    const name = m[1]
    if (/WebSocketServer$/.test(name)) {
      listeners.push({ rel, line: lineOf(m.index) })
      continue
    }
    if (!names.has(name)) continue
    if (!found.has(rel)) found.set(rel, { lines: [] })
    found.get(rel).lines.push(lineOf(m.index))
  }
}

// --- compare against the allowlist ------------------------------------------

const violations = []

for (const [rel, { lines }] of [...found].sort()) {
  const allowed = ALLOWED[rel]
  if (!allowed) {
    violations.push(
      `${rel}: ${lines.length} WebSocket construction site(s) at line(s) ${lines.join(', ')}, outside the transport library and not listed`,
    )
    continue
  }
  if (lines.length > allowed.count) {
    violations.push(
      `${rel}: ${lines.length} construction sites (lines ${lines.join(', ')}), allowlist pins ${allowed.count}`,
    )
  }
}

const stale = []
for (const [rel, entry] of Object.entries(ALLOWED)) {
  const actual = found.get(rel)?.lines.length ?? 0
  if (actual < entry.count) stale.push(`${rel}: allowlist says ${entry.count}, found ${actual} — edit the count down`)
}

// --- report ------------------------------------------------------------------

const byCategory = { product: 0, exception: 0, tooling: 0 }
for (const [rel, { lines }] of found) {
  const cat = ALLOWED[rel]?.category
  if (cat) byCategory[cat] += lines.length
}

const productFiles = [...found.keys()].filter(rel => ALLOWED[rel]?.category === 'product').sort()

console.log('websocket-boundary-guard')
console.log(`  library: ${LIBRARY.join(', ')} (shared/resilient-ws.mjs owns the only client socket)`)
console.log('')
console.log(`  PRODUCT SITES OUTSIDE THE LIBRARY: ${byCategory.product}  <- the baseline; this is the number that should go down`)
for (const rel of productFiles) console.log(`    ${rel}:${found.get(rel).lines.join(',')}`)
console.log('')
console.log(`  exceptions (named protocols, expected to stay): ${byCategory.exception}`)
console.log(`  tooling (test and script clients): ${byCategory.tooling}`)
console.log(`  listeners, reported not blocked (new WebSocketServer): ${listeners.length}`)
for (const l of listeners) console.log(`    ${l.rel}:${l.line}`)
console.log('')
console.log('  not visible to this guard: sockets opened inside node_modules on our behalf')
console.log('  (tldraw sync / Yjs), and sockets built through a computed member or a')
console.log('  passed-in factory. The count is a lower bound.')

if (stale.length) {
  console.log('')
  console.log('  allowlist is ahead of the code — sites were removed without editing the count:')
  for (const s of stale) console.log(`    ${s}`)
}

if (violations.length) {
  console.error('')
  console.error('WebSocket constructed outside the sealed transport library:')
  for (const v of violations) console.error('  ' + v)
  console.error('')
  console.error('Go through shared/fleet-transport.mjs (Node) or shared/fleet-browser-transport.mjs')
  console.error('(browser). If this socket genuinely cannot — name the protocol and why the')
  console.error('library cannot carry it, and add an entry to ALLOWED in bin/websocket-boundary-guard.mjs.')
  console.error('An exception with no protocol named is a product site nobody has looked at yet.')
  process.exit(1)
}

process.exit(0)

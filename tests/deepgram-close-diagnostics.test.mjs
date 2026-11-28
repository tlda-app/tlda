import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { PcmBacklog } from '../src/voice-indicator.mjs'

// What a close was. Every `bridge WS closed` record carried `{recording}` and
// nothing else, so a refused connection, an upstream drop after a working
// session, and a clean shutdown were one indistinguishable line: 41 of them in
// Skip's 2026-10-22 22:37-23:43 window with no way to tell them apart.
//
// Runs the production connection lifecycle in a VM with a stub transport. No
// microphone, no server, no paid recognizer session.
const source = readFileSync(new URL('../src/voice.mjs', import.meta.url), 'utf8')

function harness() {
  const timers = new Map(), sockets = [], logs = []
  let nextTimer = 0
  class Socket {
    static CONNECTING = 0
    static OPEN = 1
    constructor() { this.readyState = 0; this.sent = []; sockets.push(this) }
    close() { this.readyState = 3 } // deliberately never emits close
    send(value) { this.sent.push(value) }
    open() { this.readyState = 1; this.onopen?.() }
    emitClose(detail) { this.readyState = 3; this.onclose?.(detail) }
    emitError(detail) { this.onerror?.(detail) }
  }
  const backlog = new PcmBacklog()
  const transitions = []
  const context = vm.createContext({
    _deepgramRelayGeneration: 1, _recording: true, _backend: 'deepgram',
    _deepgramReconnectTimer: null, _deepgramConnectDeadline: null,
    DEEPGRAM_CONNECT_TIMEOUT_MS: Number(source.match(/const DEEPGRAM_CONNECT_TIMEOUT_MS = (\d+)/)?.[1]), _deepgramWs: null,
    _voiceHealthLabel: '', _timedAudioSupported: false,
    _deepgramRelayConnected: false, _dgUpstreamPaused: false, _speechEpoch: 1,
    _deepgramAudioBacklog: backlog,
    // The rest of voice.mjs's module state that this slice calls: the bridge's
    // socket-transition tracker, the dropout ring, and the backlog drain timer.
    _bridgeTransitions: { opened: detail => transitions.push({ opened: detail }), closed: detail => transitions.push({ closed: detail }) },
    _voiceTransitions: { record: (type, reason) => transitions.push({ type, reason }) },
    stopDeepgramBacklogDrain() {},
    WebSocket: Socket, URL, deepgramBridgeUrl: () => 'wss://example.invalid',
    showRecordingHud() {}, vlog(msg, data) { logs.push({ msg, data }) }, showDontSpeak() {},
    recordingTranscriptError() {},
    stopDeepgramMic() {}, deepgramHealthLabel: () => 'mic live', dgStartMsg: () => '{"type":"start"}',
    onDeepgramMessage() {},
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id },
    clearTimeout(id) { timers.delete(id) },
  })
  const start = source.indexOf('function deepgramRelayAuthorityIsCurrent(')
  const end = source.indexOf('// What the audio heartbeat should do', start)
  assert.ok(start > 0 && end > start)
  vm.runInContext(source.slice(start, end), context)
  return {
    run: code => vm.runInContext(code, context),
    fire: ms => {
      const entry = [...timers].find(([, timer]) => timer.ms === ms)
      assert.ok(entry, `expected ${ms}ms timer`)
      timers.delete(entry[0]); entry[1].fn()
    },
    sockets, logs,
    find: msg => logs.filter(entry => entry.msg === msg).at(-1),
  }
}

test('a close before the socket ever opened is reported as such, with its code', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].emitClose({ code: 1006, wasClean: false, reason: 'server said something' })
  const closed = h.find('bridge WS closed')
  assert.ok(closed, 'the close must be logged')
  assert.equal(closed.data.code, 1006)
  assert.equal(closed.data.wasClean, false)
  assert.equal(closed.data.everOpened, false, 'this socket never reached OPEN')
  assert.equal(closed.data.openedMs, null, 'so it has no open duration')
  assert.ok(Number.isFinite(closed.data.ageMs) && closed.data.ageMs >= 0, 'the attempt age is a finite number')
  // Server-supplied free text stays out of the log on purpose.
  assert.ok(!('reason' in closed.data), 'no reason text in the payload')
  assert.deepEqual(Object.keys(closed.data).sort(), ['ageMs', 'code', 'everOpened', 'openedMs', 'recording', 'wasClean'])
})

test('an opened-then-dropped socket is distinguishable from a refusal', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].open()
  const opened = h.find('bridge WS open')
  assert.ok(opened, 'the open must be logged')
  assert.ok(Number.isFinite(opened.data.handshakeMs) && opened.data.handshakeMs >= 0,
    'the handshake duration is what says whether a connection was slow')

  h.sockets[0].emitClose({ code: 1001, wasClean: true })
  const closed = h.find('bridge WS closed')
  assert.equal(closed.data.everOpened, true)
  assert.equal(closed.data.code, 1001)
  assert.equal(closed.data.wasClean, true)
  assert.ok(Number.isFinite(closed.data.openedMs) && closed.data.openedMs >= 0,
    'an upstream drop after a working session carries how long it worked')
})

test('a close event without a code is recorded as unknown rather than guessed', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].emitClose(undefined)
  const closed = h.find('bridge WS closed')
  assert.equal(closed.data.code, null)
  assert.equal(closed.data.wasClean, null)
  assert.equal(closed.data.everOpened, false)
})

test('an error carries the attempt age and whether it had opened', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].emitError({ message: 'boom' })
  const errored = h.find('bridge WS error')
  assert.equal(errored.data.message, 'boom')
  assert.equal(errored.data.everOpened, false)
  assert.ok(Number.isFinite(errored.data.ageMs))
})

test('the handshake timeout says how long it actually waited', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.fire(Number(source.match(/const DEEPGRAM_CONNECT_TIMEOUT_MS = (\d+)/)[1]))
  const timedOut = h.find('bridge WS handshake timed out')
  assert.ok(timedOut, 'the deadline must still report')
  assert.ok(Number.isFinite(timedOut.data.ageMs))
  assert.equal(timedOut.data.timeoutMs, 10000)
})

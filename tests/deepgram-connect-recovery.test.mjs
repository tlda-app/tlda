import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { PcmBacklog } from '../src/voice-indicator.mjs'

const source = readFileSync(new URL('../src/voice.mjs', import.meta.url), 'utf8')
// Execute the production connection lifecycle with deterministic transport/time
// boundaries. No microphone, server, or paid recognizer session is opened.
function harness() {
  const timers = new Map(), sockets = []
  let nextTimer = 0
  class Socket {
    static CONNECTING = 0
    static OPEN = 1
    constructor() { this.readyState = 0; this.sent = []; sockets.push(this) }
    close() { this.readyState = 3 } // deliberately never emits close
    send(value) { this.sent.push(value) }
    open() { this.readyState = 1; this.onopen?.() }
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
    clearDeepgramAudioBacklog() { backlog.clear() },
    // The rest of voice.mjs's module state that this slice calls: the bridge's
    // socket-transition tracker, the dropout ring, and the backlog drain timer.
    _bridgeTransitions: { opened: detail => transitions.push({ opened: detail }), closed: detail => transitions.push({ closed: detail }) },
    _voiceTransitions: { record: (type, reason) => transitions.push({ type, reason }) },
    stopDeepgramBacklogDrain() {},
    WebSocket: Socket, URL, deepgramBridgeUrl: () => 'wss://example.invalid',
    showRecordingHud() {}, vlog() {}, showDontSpeak() {}, recordingTranscriptError() {},
    stopDeepgramMic() {}, deepgramHealthLabel: () => 'mic live', dgStartMsg: () => '{"type":"start"}',
    onDeepgramMessage() {},
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id },
    clearTimeout(id) { timers.delete(id) },
  })
  const start = source.indexOf('function deepgramRelayAuthorityIsCurrent(')
  const end = source.indexOf('// What the audio heartbeat should do', start)
  assert.ok(start > 0 && end > start)
  vm.runInContext(source.slice(start, end), context)
  const run = code => vm.runInContext(code, context)
  const fire = ms => {
    const entry = [...timers].find(([, timer]) => timer.ms === ms)
    assert.ok(entry, `expected ${ms}ms timer`)
    timers.delete(entry[0]); entry[1].fn()
  }
  return { context, run, fire, sockets, timers, backlog }
}

test('never-open relay times out and retries without losing queued PCM', () => {
  const h = harness()
  const pcm = new Uint8Array([1, 2]).buffer
  h.backlog.push(1, pcm)
  h.run('connectDeepgramBridge(1)')
  h.run('connectDeepgramBridge(1)')
  assert.equal(h.sockets.length, 1, 'ordinary concurrent calls still share the handshake')
  h.fire(10000)
  assert.equal(h.sockets[0].readyState, 3)
  assert.equal(h.context._deepgramWs, null)
  h.fire(1000)
  assert.equal(h.sockets.length, 2)
  const recovered = []
  h.backlog.drain(1, chunk => { recovered.push(chunk); return true })
  assert.deepEqual(recovered, [pcm])
})

test('late open from retired socket cannot cancel the replacement deadline', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.fire(10000); h.fire(1000)
  h.sockets[0].open()
  assert.equal(h.sockets[0].readyState, 3)
  assert.equal(h.context._deepgramWs, h.sockets[1])
  assert.equal(h.sockets[0].sent.length, 0)
  h.fire(10000); h.fire(1000)
  assert.equal(h.sockets.length, 3)
})

test('successful open clears deadline and starts the current speech epoch', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].open()
  assert.equal(h.timers.size, 0)
  assert.equal(h.context._deepgramRelayConnected, true)
  assert.deepEqual(h.sockets[0].sent.map(JSON.parse), [{ type: 'speech_epoch', epoch: 1 }, { type: 'start' }])
})

test('voice off cancels handshake and queued retry, including already queued callbacks', () => {
  for (const waitingForRetry of [false, true]) {
    const h = harness()
    h.run('connectDeepgramBridge(1)')
    if (waitingForRetry) h.fire(10000)
    const lateCallback = [...h.timers.values()][0].fn
    h.run('_recording = false; disconnectDeepgramBridge()')
    assert.equal(h.timers.size, 0)
    lateCallback()
    h.sockets[0].open()
    assert.equal(h.timers.size, 0)
    assert.equal(h.sockets.length, 1)
    assert.equal(h.context._deepgramWs, null)
    assert.equal(h.sockets[0].sent.length, 0)
  }
})

test('ordinary close cancels deadline and schedules only one retry', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  const close = h.sockets[0].onclose
  close(); close()
  assert.equal(h.timers.size, 1)
  h.fire(1000)
  assert.equal(h.sockets.length, 2)
})

test('failed handshake without a close event is still retired at the deadline', () => {
  const h = harness()
  h.run('connectDeepgramBridge(1)')
  h.sockets[0].readyState = 3
  h.sockets[0].onerror({ message: 'handshake failed' })
  h.fire(10000); h.fire(1000)
  assert.equal(h.sockets.length, 2)
})

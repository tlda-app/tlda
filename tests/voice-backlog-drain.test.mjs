import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-backlog-drain-test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
    configurable: true,
  })
  globalThis.localStorage = dom.window.localStorage
  globalThis.Event = dom.window.Event
  globalThis.Blob = dom.window.Blob
  globalThis.MutationObserver = dom.window.MutationObserver
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (...args) => {
    const timer = realSetInterval(...args)
    timer?.unref?.()
    return timer
  }
  globalThis.BroadcastChannel = class {
    postMessage() {}
    close() {}
  }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  return dom
}

installBrowserGlobals()
const { __test, setVoiceTarget } = await import('../src/voice.mjs')

let hidden = false
Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true })

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function frame(tag) {
  return new Uint8Array([tag, 0, 0, 0]).buffer
}

// Records audio frames by tag and control messages by type, in send order.
function relay(log) {
  return {
    readyState: 1,
    bufferedAmount: 0,
    send(payload) {
      if (typeof payload !== 'string') return log.push(new Uint8Array(payload)[0])
      const { type } = JSON.parse(payload)
      if (type !== 'log') log.push(type) // client logs share the socket
    },
  }
}

function startDictating() {
  __test.resetForVoiceTest()
  hidden = false
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, {
    getSendTargets: () => ['fleet:test'],
    getAgentNames: () => ({ 'fleet:test': 'test' }),
  })
}

test('queued speech drains by itself once the socket buffer falls, with no further audio', async () => {
  startDictating()
  const log = []
  const ws = relay(log)
  try {
    __test.setRelaySocket(ws)
    ws.bufferedAmount = 200000
    __test.sendAudioChunk(frame(1))
    __test.sendAudioChunk(frame(2))
    __test.sendAudioChunk(frame(3))
    assert.deepEqual(log, [], 'a backpressured socket is handed nothing')
    assert.equal(__test.backlogSnapshot().frames, 3)

    // The speaker stops talking; the socket's buffer empties.
    ws.bufferedAmount = 0
    await wait(200)

    assert.deepEqual(log, [1, 2, 3], 'held speech is sent without a new frame to push it')
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.notEqual(__test.statusLabel(), 'buffered')
    assert.equal(__test.backlogDrainTimerRunning(), false, 'the drain timer stops once the backlog is empty')
  } finally {
    __test.resetForVoiceTest()
  }
})

test('hiding the tab lets queued speech drain completely before upstream is stopped', async () => {
  startDictating()
  const log = []
  const ws = relay(log)
  try {
    __test.setRelaySocket(ws)
    ws.bufferedAmount = 200000
    __test.sendAudioChunk(frame(1))
    __test.sendAudioChunk(frame(2))
    assert.equal(__test.backlogSnapshot().frames, 2)

    // The tab is backgrounded while speech is still queued.
    hidden = true
    __test.reconcileUpstream()
    assert.equal(__test.upstreamPaused(), false, 'upstream stays open while queued speech can still go out')
    assert.deepEqual(log, [], 'no stop is sent ahead of the queued speech')

    ws.bufferedAmount = 0
    await wait(200)

    assert.deepEqual(log, [1, 2, 'stop'], 'all queued speech goes out, then stop')
    assert.equal(__test.upstreamPaused(), true)
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.equal(__test.backlogDrainTimerRunning(), false)
  } finally {
    __test.resetForVoiceTest()
  }
})

test('with nothing queued, hiding the tab stops upstream at once', () => {
  startDictating()
  const log = []
  try {
    __test.setRelaySocket(relay(log))
    hidden = true
    __test.reconcileUpstream()
    assert.deepEqual(log, ['stop'])
    assert.equal(__test.upstreamPaused(), true)
  } finally {
    __test.resetForVoiceTest()
  }
})

test('discarding the backlog stops the drain timer', () => {
  startDictating()
  const ws = relay([])
  try {
    __test.setRelaySocket(ws)
    ws.bufferedAmount = 200000
    __test.sendAudioChunk(frame(1))
    assert.equal(__test.backlogDrainTimerRunning(), true)
    __test.resetForVoiceTest()
    assert.equal(__test.backlogDrainTimerRunning(), false)
  } finally {
    __test.resetForVoiceTest()
  }
})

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
    name: 'voice-socket-backpressure-test',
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
  return dom
}

function frame(tag) {
  return new Uint8Array([tag, 0, 0, 0]).buffer
}

function relay(sent) {
  return {
    readyState: 1,
    bufferedAmount: 0,
    send(payload) {
      if (typeof payload !== 'string') sent.push(new Uint8Array(payload)[0])
    },
  }
}

test('audio is held in the backlog, not poured into a stalled socket, and replays in order on the next socket', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget } = voice

  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    setVoiceTarget(textarea, {
      getSendTargets: () => ['fleet:test'],
      getAgentNames: () => ({ 'fleet:test': 'test' }),
    })

    const first = []
    const ws1 = relay(first)
    __test.setRelaySocket(ws1)
    __test.sendAudioChunk(frame(1))
    assert.deepEqual(first, [1])
    assert.equal(__test.backlogSnapshot().frames, 0)

    // The link stalls: the socket stays OPEN but its send buffer grows.
    ws1.bufferedAmount = 200000
    __test.sendAudioChunk(frame(2))
    __test.sendAudioChunk(frame(3))
    assert.deepEqual(first, [1], 'nothing more is handed to the stalled socket')
    assert.equal(__test.backlogSnapshot().frames, 2)
    assert.equal(__test.statusLabel(), 'buffered')

    // It closes (1006) and a new socket comes up for the same epoch.
    ws1.readyState = 3
    const second = []
    __test.setRelaySocket(relay(second))
    __test.sendAudioChunk(frame(4))
    assert.deepEqual(second, [2, 3, 4], 'held audio goes first, then the new frame')
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.notEqual(__test.statusLabel(), 'buffered')
  } finally {
    __test.setRecording(false)
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Skip, 2026-12-02: "nothing he says is ever silently dropped". Every way said
// speech is lost now says so under the composer as "~N s not transcribed": queued
// speech retired at a boundary (a tap counts as accepting the transcript, his
// rule of Nov 6 and 9), a final said while he was editing, and queued speech
// from an older epoch found when the queue drains.

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let mockAddModuleError = null

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-mic-dead-liveness-test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      sendBeacon: () => true,
      permissions: {
        query: async () => ({ state: mockPermissionState }),
      },
      mediaDevices: {
        getUserMedia: (...args) => mockGetUserMedia(...args),
      },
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
  globalThis.AudioContext = class {
    constructor() {
      this.state = 'running'
      this.currentTime = 0
      this.audioWorklet = {
        addModule: async () => {
          if (mockAddModuleError) throw mockAddModuleError
        },
      }
    }
    async resume() {
      this.state = 'running'
    }
    createMediaStreamSource() {
      return {
        connect() {},
        disconnect() {},
      }
    }
    async close() {
      this.state = 'closed'
    }
  }
  globalThis.AudioWorkletNode = class {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage() {},
      }
    }
    disconnect() {}
  }
  return dom
}

function makeMockTrack(overrides = {}) {
  const settings = overrides.settings ?? { sampleRate: 16000, channelCount: 1 }
  const track = {
    label: 'MacBook Air Microphone (Built-in)',
    muted: false,
    enabled: true,
    readyState: 'live',
    onmute: null,
    onunmute: null,
    onended: null,
    stopped: false,
    getSettings() {
      return settings
    },
    stop() {
      this.stopped = true
      this.readyState = 'ended'
    },
    ...overrides,
  }
  return track
}

function makeMockStream(tracks) {
  return {
    getAudioTracks: () => tracks,
    getTracks: () => tracks,
  }
}


installBrowserGlobals()
const voice = await import('../src/voice.mjs')
const { __test, setVoiceTarget } = voice

function attachTarget() {
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  return textarea
}

function recordingWithRelay() {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
}

const pending = () => document.getElementById('voice-pending')

test('a tap in the composer retires queued speech, as Skip ruled, and says how much', async () => {
  recordingWithRelay()
  __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, text: 'so the point is', is_final: false })
  __test.queueSpeech(30)
  __test.enterEdit({ type: 'click', isTrusted: true })
  assert.equal(__test.backlogSeconds(), 0)
  assert.equal(pending()?.textContent, '~30 s not transcribed — queued speech discarded (edit: click)')
  __test.resetForVoiceTest()
})

test('a message boundary still clears queued speech, and says how much', async () => {
  recordingWithRelay()
  __test.queueSpeech(8)
  __test.advanceSpeechEpoch('send')
  assert.equal(__test.backlogSeconds(), 0)
  assert.equal(pending()?.textContent, '~8 s not transcribed — queued speech discarded (send)')
  __test.resetForVoiceTest()
})

test('a final said while he was editing is reported, not silently dropped', async () => {
  recordingWithRelay()
  __test.enterEdit({ type: 'input', isTrusted: true })
  const epoch = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'please keep these five words', is_final: true, from_finalize: true })
  assert.match(pending()?.textContent || '', /^~2 s not transcribed — "please keep these five words" said while you were editing$/)
  __test.resetForVoiceTest()
})

test('queued speech from an older epoch is reported when the queue drains', async () => {
  const { PcmBacklog } = await import('../src/voice-indicator.mjs')
  const backlog = new PcmBacklog()
  backlog.push(1, new ArrayBuffer(32000))
  backlog.push(2, new ArrayBuffer(16000))
  const sent = []
  backlog.drain(2, chunk => { sent.push(chunk.byteLength); return true })
  assert.deepEqual(sent, [16000])
  assert.equal(backlog.lastStaleBytes, 32000, 'the second of older speech is counted, so the caller can say it was lost')
})

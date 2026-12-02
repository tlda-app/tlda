import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Skip, 2026-12-02: "I have asked for more info than just 'dead'", and, while
// speech waits for text, "a line of underscores or whatever". The status word
// keeps its eight characters; a cause line under it says why, with times, and
// a tap opens the details. Under the composer, speech said and not yet written
// grows as underscores, and dropped speech stays as "~N s not transcribed".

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

test('speech said with no text back shows under the composer as underscores that grow, and goes when text arrives', async () => {
  recordingWithRelay()
  __test.startedTalkingAt(Date.now() - 6_000)
  __test.tick()
  assert.match(pending()?.textContent || '', /^_{6} 6 s said, no text yet/)
  __test.startedTalkingAt(Date.now() - 9_000)
  __test.tick()
  assert.match(pending()?.textContent || '', /^_{9} 9 s said, no text yet/, 'it grows a second at a time')
  __test.markVoiceResult()
  assert.equal(pending(), null, 'text arrived: the placeholder goes')
  __test.resetForVoiceTest()
})

test('queued speech that is discarded stays as a plain notice of how much', async () => {
  recordingWithRelay()
  __test.queueSpeech(12)
  __test.tick()
  assert.match(pending()?.textContent || '', /12 s said, no text yet/)
  __test.discardQueuedSpeech('edit: click')
  assert.equal(pending()?.textContent, '~12 s not transcribed — queued speech discarded (edit: click)')
  assert.equal(pending()?.dataset.lost, 'true')
  __test.tick()
  assert.match(pending()?.textContent || '', /not transcribed/, 'it stays')
  __test.resetForVoiceTest()
})

test('a not-live mic says why in words, with a time, and logs the detail block', async () => {
  recordingWithRelay()
  mockPermissionState = 'granted'
  const track = makeMockTrack({ label: 'iPhone Microphone' })
  mockGetUserMedia = async () => makeMockStream([track])
  await __test.startDeepgramMic()
  track.muted = true
  track.onmute()
  __test.tick()
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.match(__test.cause(), /^muted by the OS since \d\d:\d\d:\d\d$/)
  assert.match(document.querySelector('#voice-hud [data-voice-cause]')?.textContent || '', /muted by the OS since/)
  assert.match(__test.causeDetails(), /mic: iPhone Microphone · track live, muted · AudioContext running/)
  assert.match(__test.causeDetails(), /\d\d:\d\d:\d\d mic track muted by the OS \(iPhone Microphone\)/)
  assert.ok(__test.voiceLogs().some(line => line.includes('voice cause') && line.includes('muted by the OS')), 'the detail block is logged on the transition')
  // A tap opens the details under the cause.
  document.querySelector('#voice-hud [data-voice-cause]').dispatchEvent(new window.Event('click', { bubbles: true }))
  assert.match(document.querySelector('#voice-hud [data-voice-cause]')?.textContent || '', /AudioContext running/)
  __test.resetForVoiceTest()
})

test('a refused mic request names the refusal, never a bare "dead"', async () => {
  recordingWithRelay()
  mockPermissionState = 'prompt'
  mockGetUserMedia = async () => { throw Object.assign(new Error('none'), { name: 'NotFoundError' }) }
  await __test.startDeepgramMic()
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.equal(__test.cause(), 'no microphone found')
  assert.match(__test.causeDetails(), /mic request refused \(NotFoundError\)/)
  mockPermissionState = 'granted'
  __test.resetForVoiceTest()
})

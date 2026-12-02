import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Skip, 2026-12-02: "I have asked for more info than just 'dead'", and, while
// speech waits for text, "a line of underscores or whatever". The status word
// replaces "mic live" and the HUD's second line says why, briefly; a tap steps
// through the details in that line (chat#11042877: no extra rows, no wrapping). Under the composer, speech said and not yet written
// shows where the text will land, in the composer, and what was lost goes to
// the log and the mic details (Skip: "ghost text", nothing else on screen).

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

test('speech queued and not yet sent shows as a mark where the text will land, in the composer, and is never sent', async () => {
  recordingWithRelay()
  const textarea = document.querySelector('textarea:last-of-type')
  const epoch = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'so the point is', is_final: true })
  assert.equal(textarea.value, 'so the point is')
  __test.queueSpeech(2)
  __test.tick()
  assert.equal(textarea.value, 'so the point is', 'a short queue shows nothing')
  __test.queueSpeech(3)
  __test.tick()
  assert.match(textarea.value, /^so the point is ?▁{5}$/)
  __test.queueSpeech(4)
  __test.tick()
  assert.match(textarea.value, /▁{9}$/, 'a block per second queued')
  assert.equal(voice.stripPendingSpeechMark(textarea.value).trim(), 'so the point is', 'a send never carries the mark')
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'that it works', is_final: false })
  assert.doesNotMatch(textarea.value, /▁/, 'the text replaces the mark where it stood')
  assert.match(textarea.value, /^so the point is that/, 'the new words begin where the mark was')
  assert.equal(document.getElementById('voice-pending'), null, 'nothing outside the text field')
  __test.resetForVoiceTest()
})

test('speech heard with nothing queued never marks the composer: noise moves the mic and the recognizer but makes no words', async () => {
  recordingWithRelay()
  const textarea = document.querySelector('textarea:last-of-type')
  const epoch = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'so the point is', is_final: true })
  __test.deepgramMessage({ type: 'speech_started', epoch })
  await new Promise(resolve => setTimeout(resolve, 10))
  __test.tick()
  assert.equal(textarea.value, 'so the point is')
  __test.resetForVoiceTest()
})

test('speech that is lost goes to the log and the mic details, not to a line on screen', async () => {
  recordingWithRelay()
  __test.queueSpeech(12)
  __test.discardQueuedSpeech('edit: click')
  assert.equal(document.getElementById('voice-pending'), null)
  assert.match(__test.causeDetails(), /lost since the last send: ~12 s not transcribed — queued speech discarded \(edit: click\)/)
  assert.ok(__test.voiceLogs().some(line => line.includes('speech not transcribed') && line.includes('edit: click')))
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
  // The HUD keeps its two lines: the status, and one short reason under it.
  const reasonRow = () => document.querySelector('#voice-hud [data-voice-reason]')
  assert.equal(reasonRow()?.textContent, 'muted by the OS')
  assert.equal(reasonRow().style.whiteSpace, 'nowrap')
  assert.equal(document.querySelectorAll('#voice-hud > div').length, 2, 'status line and reason line, nothing more')
  assert.match(__test.causeDetails(), /mic: iPhone Microphone · track live, muted · AudioContext running/)
  assert.match(__test.causeDetails(), /\d\d:\d\d:\d\d mic track muted by the OS \(iPhone Microphone\)/)
  assert.ok(__test.voiceLogs().some(line => line.includes('voice cause') && line.includes('muted by the OS')), 'the detail block is logged on the transition')
  // A tap steps through the details in the same line; the HUD does not grow.
  reasonRow().dispatchEvent(new window.Event('click', { bubbles: true }))
  assert.match(reasonRow()?.textContent || '', /AudioContext running/)
  assert.equal(document.querySelectorAll('#voice-hud > div').length, 2)
  assert.match(reasonRow()?.title || '', /muted by the OS since/)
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

// The bath, 2026-12-02: noise kept the mic level audible with nothing to
// transcribe, and the status read "reconnecting" ("recognizer silent for 117 s
// while you speak") with the socket and recognizer fine.
test('noise with nothing heard by the recognizer is not "reconnecting"', async () => {
  recordingWithRelay()
  __test.setMicAudible(true, 120_000)
  __test.tick()
  assert.notEqual(__test.statusLabel(), 'reconnecting')
  assert.notEqual(__test.statusLabel(), 'waiting')
  __test.resetForVoiceTest()
})

test('noise the recognizer heard as speech stops reading "waiting" once the bridge goes idle, and the cause is logged once', async () => {
  recordingWithRelay()
  const epoch = __test.state().speechEpoch
  __test.speechHeardAt(Date.now() - 12_000)
  __test.tick()
  __test.speechHeardAt(Date.now() - 13_000)
  __test.tick()
  assert.equal(__test.statusLabel(), 'waiting')
  assert.equal(__test.voiceLogs().filter(line => line.includes('voice cause') && line.includes('no text yet')).length, 1, 'not once a second')
  __test.deepgramMessage({ type: 'status', status: 'idle', epoch })
  __test.tick()
  assert.notEqual(__test.statusLabel(), 'waiting')
  __test.resetForVoiceTest()
})

test('speech the recognizer heard with no text back reads "waiting": no text yet, for how long', async () => {
  recordingWithRelay()
  __test.speechHeardAt(Date.now() - 4_000)
  assert.notEqual(__test.statusLabel(), 'waiting', 'a short wait is normal')
  __test.speechHeardAt(Date.now() - 10_000)
  __test.tick()
  assert.equal(__test.statusLabel(), 'waiting')
  assert.equal(__test.cause(), 'no text yet for 10 s since the recognizer heard speech')
  assert.equal(__test.reasonShort(), 'no text yet · 10 s')
  __test.markVoiceResult()
  assert.notEqual(__test.statusLabel(), 'waiting', 'text arrived')
  __test.resetForVoiceTest()
})

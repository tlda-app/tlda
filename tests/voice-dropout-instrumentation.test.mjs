import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

let mockGetUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] })
let mockPermissionState = 'granted'
let mockAddModuleError = null
const deviceListeners = new Set()

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-dropout-instrumentation-test',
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
        addEventListener: (type, fn) => { if (type === 'devicechange') deviceListeners.add(fn) },
        removeEventListener: (type, fn) => { if (type === 'devicechange') deviceListeners.delete(fn) },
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
const { __test, getVoiceRuntimeSummary, setVoiceTarget } = voice

// Counts in the summary are for the whole tab, so each check reads a delta.
const counts = () => getVoiceRuntimeSummary(Date.now()).transitions.counts
const delta = (before, after) => Object.fromEntries(Object.entries(after)
  .map(([key, value]) => [key, value - (before[key] || 0)]).filter(([, value]) => value !== 0))

async function startMic(track) {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  const sent = []
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send(data) { sent.push(data) } })
  mockPermissionState = 'granted'
  mockAddModuleError = null
  mockGetUserMedia = async () => makeMockStream([track])
  await __test.startDeepgramMic()
  return sent
}

test('the last non-zero mic frame is tracked apart from zero-PCM frames, and frames sent are counted', async () => {
  const sent = await startMic(makeMockTrack())
  assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.lastNonZeroMicFrameAgoMs, null, 'no non-zero frame yet')
  const framesBefore = getVoiceRuntimeSummary(Date.now()).frames.sent
  __test.workletMessage({ pcm: new Int16Array([0, 0, 0, 0]).buffer })
  assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.lastNonZeroMicFrameAgoMs, null, 'ambient silence is not a non-zero frame')
  __test.workletMessage({ pcm: new Int16Array([0, 200, -200, 0]).buffer })
  const heard = getVoiceRuntimeSummary(Date.now())
  assert.ok(heard.deepgram.lastNonZeroMicFrameAgoMs >= 0 && heard.deepgram.lastNonZeroMicFrameAgoMs < 1000)
  await new Promise(resolve => setTimeout(resolve, 30))
  __test.workletMessage({ pcm: new Int16Array([0, 0, 0, 0]).buffer })
  const after = getVoiceRuntimeSummary(Date.now())
  assert.ok(after.deepgram.lastNonZeroMicFrameAgoMs >= 25, 'a later zero frame does not move it')
  assert.ok(after.deepgram.zeroPcmMs >= 0)
  const pcmSent = sent.filter(data => typeof data !== 'string')  // the rest are JSON control messages
  assert.equal(after.frames.sent - framesBefore, pcmSent.length, 'one count per PCM frame actually sent to the bridge')
  assert.equal(pcmSent.length, 3)
  assert.ok(after.frames.lastSentAgoMs >= 0)
  __test.resetForVoiceTest()
  assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.lastNonZeroMicFrameAgoMs, null, 'a stopped mic forgets it')
})

test('track mute, unmute and end, and device changes, are counted in the transition ring', async () => {
  const track = makeMockTrack()
  await startMic(track)
  const before = counts()
  track.onmute()
  track.onunmute()
  for (const listener of deviceListeners) listener()
  for (const listener of deviceListeners) listener()
  track.onended()
  assert.deepEqual(delta(before, counts()), { 'track:mute': 1, 'track:unmute': 1, 'device:change': 2, 'track:ended': 1 })
  const recent = getVoiceRuntimeSummary(Date.now()).transitions.recent.slice(-5)
  assert.deepEqual(recent.map(entry => `${entry.type}:${entry.reason}`),
    ['track:mute', 'track:unmute', 'device:change', 'device:change', 'track:ended'])
  assert.equal(deviceListeners.size, 0, 'stopping the mic removes the device listener')
  __test.resetForVoiceTest()
})

test('bridge reports of newer received audio and failed upstream connects are counted; jitter is not new audio', async () => {
  await startMic(makeMockTrack())
  const before = getVoiceRuntimeSummary(Date.now())
  const failuresBefore = before.transitions.counts['bridge:upstream-connect-failed'] || 0
  __test.deepgramMessage({ type: 'bridge_telemetry', bridge: { lastBrowserAudioAgoMs: 2000, reconnectCount: 2 } })
  __test.deepgramMessage({ type: 'bridge_telemetry', bridge: { lastBrowserAudioAgoMs: 100000, reconnectCount: 2 } })
  // Delivery jitter with no new audio: the same last audio, reported up to 40 ms sooner.
  for (const ago of [1990, 1975, 1960]) __test.deepgramMessage({ type: 'bridge_telemetry', bridge: { lastBrowserAudioAgoMs: ago, reconnectCount: 2 } })
  __test.deepgramMessage({ type: 'bridge_telemetry', bridge: { lastBrowserAudioAgoMs: 1, reconnectCount: 3 } })
  const after = getVoiceRuntimeSummary(Date.now())
  assert.equal(after.frames.bridgeAudioReports - before.frames.bridgeAudioReports, 2, 'an older report and jitter are not newer audio')
  assert.ok(after.frames.bridgeLastAudioAgoMs >= 0 && after.frames.bridgeLastAudioAgoMs < 1000)
  assert.equal((after.transitions.counts['bridge:upstream-connect-failed'] || 0) - failuresBefore, 1)
  __test.resetForVoiceTest()
})

test('recording on and off and the composer target are counted; nothing carries a device label', async () => {
  __test.resetForVoiceTest()
  const before = counts()
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, { getSendTargets: () => ['fleet:tlda'], getAgentNames: () => ({ 'fleet:tlda': 'tlda' }) })
  __test.forceDeepgram()
  mockGetUserMedia = async () => makeMockStream([makeMockTrack()])
  voice.toggleRecording()
  await new Promise(resolve => setTimeout(resolve, 20))
  voice.stopRecording()
  const changed = delta(before, counts())
  assert.equal(changed['composer:attached'], 1)
  assert.equal(changed['recording:on'], 1, JSON.stringify(changed))
  assert.equal(changed['recording:off'], 1, JSON.stringify(changed))
  const summary = getVoiceRuntimeSummary(Date.now())
  assert.ok(!JSON.stringify({ frames: summary.frames, transitions: summary.transitions }).includes('Microphone'))
  __test.resetForVoiceTest()
})

test('resetForVoiceTest clears the frame counters and the transition ring', async () => {
  await startMic(makeMockTrack())
  __test.workletMessage({ pcm: new Int16Array([0, 200, -200, 0]).buffer })
  __test.resetForVoiceTest()
  const summary = getVoiceRuntimeSummary(Date.now())
  assert.equal(summary.frames.sent, 0)
  assert.equal(summary.frames.results, 0)
  assert.deepEqual(summary.transitions, { capacity: 64, total: 0, counts: {}, recent: [] })
})

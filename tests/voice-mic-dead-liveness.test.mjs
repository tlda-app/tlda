import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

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

function parseVoiceLog(entries, prefix) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    const idx = entry.indexOf(prefix)
    if (idx === -1) continue
    // The event's own line: its message is followed by its JSON or nothing,
    // not a later line (such as \`voice cause\`) that quotes it.
    const rest = entry.slice(idx + prefix.length)
    if (rest && !/^\s*\{/.test(rest)) continue
    const jsonPart = rest.trim()
    return jsonPart ? JSON.parse(jsonPart) : {}
  }
  return null
}

installBrowserGlobals()
const voice = await import('../src/voice.mjs')
const { __test, getVoiceRuntimeSummary, setVoiceTarget } = voice

function attachTarget() {
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, {
    getSendTargets: () => ['fleet:tlda'],
    getAgentNames: () => ({ 'fleet:tlda': 'tlda' }),
  })
  return textarea
}

// The status row alone: a cause line under it says why the word is what it is.
function hudStatusText() {
  return document.querySelector('#voice-hud [data-voice-state]')?.textContent || ''
}

function hudVoiceState() {
  return document.querySelector('#voice-hud [data-voice-state]')?.dataset?.voiceState || null
}

test('voiceStatusLabel returns 8-char "mic dead" on getUserMedia failures and audioWorklet.addModule failures, winning over buffered/reconnecting', async () => {
  const failureCases = [
    {
      name: 'permission denied',
      permission: 'denied',
      err: Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }),
      expectedLabel: 'mic denied — check permissions',
    },
    {
      name: 'no microphone',
      permission: 'prompt',
      err: Object.assign(new Error('Device not found'), { name: 'NotFoundError' }),
      expectedLabel: 'no microphone found',
    },
    {
      name: 'not readable / busy',
      permission: 'granted',
      err: Object.assign(new Error('Hardware in use'), { name: 'NotReadableError' }),
      expectedLabel: 'microphone unavailable or busy',
    },
    {
      name: 'generic getUserMedia error',
      permission: 'granted',
      err: Object.assign(new Error('Overconstrained'), { name: 'OverconstrainedError' }),
      expectedLabel: 'microphone unavailable',
    },
  ]

  for (const tc of failureCases) {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    attachTarget()
    // Even with a backpressured socket that would otherwise report 'buffered', 'mic dead' must win.
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 256 * 1024, send() {} })

    mockPermissionState = tc.permission
    mockAddModuleError = null
    mockGetUserMedia = async () => {
      throw tc.err
    }

    await __test.startDeepgramMic()
    assert.equal(__test.healthLabel(), tc.expectedLabel, `${tc.name}: healthLabel`)
    assert.equal(__test.livenessStatus(), 'no-input', `${tc.name}: livenessStatus`)
    assert.equal(__test.statusLabel(), 'mic dead', `${tc.name}: statusLabel`)
    assert.equal(__test.statusLabel().length, 8)
    assert.equal(hudVoiceState(), 'mic dead', `${tc.name}: HUD dataset.voiceState`)
  }

  // audioWorklet.addModule failure:
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 256 * 1024, send() {} })
  mockPermissionState = 'granted'
  mockAddModuleError = Object.assign(new Error('Worklet load failed'), { name: 'AbortError' })
  mockGetUserMedia = async () => makeMockStream([makeMockTrack()])

  await __test.startDeepgramMic()
  assert.equal(__test.healthLabel(), 'mic unavailable; tap to retry')
  assert.equal(__test.livenessStatus(), 'no-input')
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.equal(hudVoiceState(), 'mic dead')
  mockAddModuleError = null
  __test.resetForVoiceTest()
})

test('voiceStatusLabel returns "mic dead" on worklet frame timeout and track.onended across connected, idle, and buffered states', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const track = makeMockTrack()
  mockPermissionState = 'granted'
  mockAddModuleError = null
  mockGetUserMedia = async () => makeMockStream([track])

  await __test.startDeepgramMic()
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')

  // Simulate worklet frame timeout (> 1500ms) while recognizer is 'connected':
  const staleFrameAt = Date.now() - 2500
  __test.setLastMicFrameTime(staleFrameAt)
  assert.equal(__test.livenessStatus(), 'no-input')
  assert.equal(__test.healthLabel(), 'no mic input')
  assert.equal(__test.statusLabel(), 'mic dead')

  // Even when recognizer status is 'idle' (upstream conserved), a dead/timed-out mic must report 'no mic input' -> 'mic dead', never 'paused; speak to resume' -> 'mic live':
  __test.setRecognizerStatus('idle')
  assert.equal(__test.healthLabel(), 'no mic input')
  assert.equal(__test.statusLabel(), 'mic dead')

  // Watchdog updates the rendered HUD word to 'mic dead -> tlda':
  __test.runLivenessWatchdog()
  assert.equal(hudStatusText(), 'mic dead -> tlda')
  assert.equal(hudVoiceState(), 'mic dead')

  // Recover with a fresh worklet frame:
  __test.setRecognizerStatus('connected')
  __test.workletMessage({ pcm: new Int16Array([0, 200, -200, 0]).buffer })
  __test.runLivenessWatchdog()
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')

  // OS kills the mic track -> track.onended fires -> 'mic stopped; restarting' -> 'mic dead':
  assert.equal(typeof track.onended, 'function')
  track.onended()
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.equal(hudStatusText(), 'mic dead -> tlda')
  assert.equal(hudVoiceState(), 'mic dead')

  __test.resetForVoiceTest()
})

test('get-user-media-resolved logs track metadata and track.onmute / track.onunmute immediately flip HUD between "mic dead" and "mic live"', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

  const track = makeMockTrack({
    label: 'AirPods Pro Hands-Free',
    muted: false,
    enabled: true,
    readyState: 'live',
    settings: { sampleRate: 48000, channelCount: 1 },
  })
  mockGetUserMedia = async () => makeMockStream([track])

  await __test.startDeepgramMic()

  const resolvedLog = parseVoiceLog(
    __test.voiceLogs().filter(line => line.includes('"phase":"get-user-media-resolved"')),
    'mic native start phase',
  )
  assert.deepEqual(resolvedLog, {
    micAttempt: resolvedLog.micAttempt,
    phase: 'get-user-media-resolved',
    audioTrackCount: 1,
    trackLabel: 'AirPods Pro Hands-Free',
    trackMuted: false,
    trackEnabled: true,
    trackReadyState: 'live',
    sampleRate: 48000,
    channelCount: 1,
  })
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')

  // Mute track: even if worklet keeps posting silent frames and recognizer is 'idle' or 'connected', HUD must immediately show 'mic dead':
  __test.setRecognizerStatus('idle')
  track.muted = true
  track.onmute()

  const muteLog = parseVoiceLog(__test.voiceLogs(), 'mic track muted')
  assert.deepEqual(muteLog, {
    label: 'AirPods Pro Hands-Free',
    readyState: 'live',
  })
  assert.equal(__test.livenessStatus(), 'no-input')
  assert.equal(__test.healthLabel(), 'no mic input')
  assert.equal(__test.statusLabel(), 'mic dead')
  assert.equal(hudStatusText(), 'mic dead -> tlda')
  assert.equal(hudVoiceState(), 'mic dead')

  // Silent worklet frames arriving while track.muted === true must NOT flip status back to 'mic live':
  __test.workletMessage({ pcm: new Int16Array(128).buffer })
  assert.equal(__test.livenessStatus(), 'no-input')
  assert.equal(__test.statusLabel(), 'mic dead')

  // Unmute track: HUD immediately flips back to 'mic live':
  __test.setRecognizerStatus('connected')
  track.muted = false
  track.onunmute()

  const unmuteLog = parseVoiceLog(__test.voiceLogs(), 'mic track unmuted')
  assert.deepEqual(unmuteLog, {
    label: 'AirPods Pro Hands-Free',
    readyState: 'live',
  })
  assert.equal(__test.livenessStatus(), 'live')
  assert.equal(__test.healthLabel(), 'mic live; waiting for speech')
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')
  assert.equal(hudVoiceState(), 'mic live')

  // Disabled track (track.enabled = false) also reports 'no-input' / 'mic dead':
  track.enabled = false
  assert.equal(__test.livenessStatus(), 'no-input')
  assert.equal(__test.healthLabel(), 'no mic input')
  assert.equal(__test.statusLabel(), 'mic dead')

  __test.resetForVoiceTest()
})

test('unmuted live track sending all-zero Int16 frames keeps HUD at "mic live" while advancing zeroPcmMs in audio heartbeat and resetting to 0 on non-zero PCM', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  try {
    t.mock.timers.setTime(10_000)
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    attachTarget()
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

    const track = makeMockTrack({
      label: 'MacBook Air Microphone',
      muted: false,
      enabled: true,
      readyState: 'live',
    })
    mockGetUserMedia = async () => makeMockStream([track])

    await __test.startDeepgramMic()
    assert.equal(__test.statusLabel(), 'mic live')

    // Deliver all-zero Int16 frames across 3 seconds (quiet room / Voice Isolation gating):
    for (let step = 1; step <= 3; step++) {
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
    }

    // HUD must stay 'mic live' (no false-positive 'mic dead' flicker on digital silence when track is unmuted and live):
    assert.equal(__test.livenessStatus(), 'live')
    assert.equal(__test.statusLabel(), 'mic live')
    assert.equal(hudStatusText(), 'mic live -> tlda')
    assert.equal(hudVoiceState(), 'mic live')

    const zeroHeartbeat = parseVoiceLog(__test.voiceLogs(), 'audio heartbeat')
    assert.ok(zeroHeartbeat, 'expected audio heartbeat log')
    assert.equal(zeroHeartbeat.trackMuted, false)
    assert.equal(zeroHeartbeat.zeroPcmMs, 3000)
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.zeroPcmMs, 3000)
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.trackMuted, false)

    // Now deliver a frame containing a non-zero Int16 sample:
    t.mock.timers.tick(200)
    __test.workletMessage({ pcm: new Int16Array([0, 0, 512, -512, 0]).buffer })
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.zeroPcmMs, 0)

    // Advance to the next 1s audio heartbeat tick without new zero frames:
    t.mock.timers.tick(800)
    const liveHeartbeat = parseVoiceLog(__test.voiceLogs(), 'audio heartbeat')
    assert.equal(liveHeartbeat.trackMuted, false)
    assert.equal(liveHeartbeat.zeroPcmMs, 0)
    assert.equal(__test.statusLabel(), 'mic live')
  } finally {
    __test.resetForVoiceTest()
  }
})

test('healthy Deepgram idle pause keeps HUD at "mic live" across connected -> idle -> connected while preserving "buffered" for real buffering and "mic dead" for dead mic', async () => {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  attachTarget()
  const relay = { readyState: 1, bufferedAmount: 0, send() {} }
  __test.setRelaySocket(relay)

  const track = makeMockTrack({
    label: 'MacBook Air Microphone',
    muted: false,
    enabled: true,
    readyState: 'live',
  })
  mockGetUserMedia = async () => makeMockStream([track])

  await __test.startDeepgramMic()
  const epoch = __test.state().speechEpoch
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')

  // Bridge enters idle cutoff: status message arrives with status: 'idle' on the current epoch.
  // Because deepgramRecognizerAcceptsAudio() is true during 'idle' and PCM frames still stream to the bridge's
  // pre-roll/RMS wake detector, the HUD must remain 'mic live' and never oscillate to 'buffered'.
  __test.deepgramMessage({ type: 'status', status: 'idle', epoch })
  assert.equal(__test.livenessStatus(), 'live')
  assert.equal(__test.healthLabel(), 'paused; speak to resume')
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')
  assert.equal(hudVoiceState(), 'mic live')

  // 1s liveness watchdog tick while idle must also keep HUD at 'mic live':
  __test.setLastMicFrameTime(Date.now() - 200)
  __test.runLivenessWatchdog()
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')
  assert.equal(hudVoiceState(), 'mic live')

  // Bridge wakes back to 'connected' -> still 'mic live':
  __test.deepgramMessage({ type: 'status', status: 'connected', epoch })
  assert.equal(__test.statusLabel(), 'mic live')
  assert.equal(hudStatusText(), 'mic live -> tlda')

  // Real buffering conditions during 'idle' or 'connected' must still report 'buffered':
  __test.deepgramMessage({ type: 'status', status: 'idle', epoch })
  assert.equal(__test.statusLabel(), 'mic live')

  // 1) Non-empty client audio backlog:
  __test.queueBacklogFrame(new Int16Array([1, 2, 3]).buffer)
  assert.equal(__test.statusLabel(), 'buffered')
  __test.sendAudioChunk(new Int16Array([4, 5, 6]).buffer) // flushes backlog since idle accepts audio
  assert.equal(__test.backlogSnapshot().frames, 0)
  assert.equal(__test.statusLabel(), 'mic live')

  // 2) WebSocket backpressure (bufferedAmount > 16384):
  relay.bufferedAmount = 32768
  assert.equal(__test.statusLabel(), 'buffered')
  relay.bufferedAmount = 0
  assert.equal(__test.statusLabel(), 'mic live')

  // 3) Recognizer status null (bridge not yet ready):
  __test.setRecognizerStatus(null)
  assert.equal(__test.statusLabel(), 'buffered')
  __test.setRecognizerStatus('idle')
  assert.equal(__test.statusLabel(), 'mic live')

  // 4) Unacknowledged epoch advance (_deepgramReadyEpoch !== _speechEpoch):
  voice.resetTranscript()
  const nextEpoch = __test.state().speechEpoch
  assert.notEqual(nextEpoch, epoch)
  assert.equal(__test.statusLabel(), 'buffered')
  __test.deepgramMessage({ type: 'epoch_ready', epoch: nextEpoch })
  assert.equal(__test.statusLabel(), 'mic live')

  // Dead mic conditions during 'idle' must still report 'mic dead':
  __test.deepgramMessage({ type: 'status', status: 'idle', epoch: nextEpoch })
  __test.setLastMicFrameTime(Date.now() - 2000)
  assert.equal(__test.statusLabel(), 'mic dead')
  __test.setLastMicFrameTime(Date.now() - 100)
  assert.equal(__test.statusLabel(), 'mic live')

  track.muted = true
  assert.equal(__test.statusLabel(), 'mic dead')
  track.muted = false
  assert.equal(__test.statusLabel(), 'mic live')

  __test.resetForVoiceTest()
})

test('external wireless receiver / dongle sending all-zero Int16 PCM surfaces 8-char "no sound" + device detail after 5s, clears immediately on non-zero PCM, warns at 15s on wireless Tx drop, and never warns on built-in mics', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  try {
    t.mock.timers.setTime(20_000)
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    attachTarget()
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })

    // 1. Built-in mic streaming all-zero PCM for 30s must NEVER warn or leave 'mic live':
    const builtinTrack = makeMockTrack({
      label: 'MacBook Air Microphone (Built-in)',
      muted: false,
      enabled: true,
      readyState: 'live',
    })
    mockGetUserMedia = async () => makeMockStream([builtinTrack])
    await __test.startDeepgramMic()
    for (let step = 1; step <= 60; step++) {
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
      __test.runLivenessWatchdog()
    }
    assert.equal(__test.statusLabel(), 'mic live')
    assert.equal(hudVoiceState(), 'mic live')
    assert.equal(document.querySelector('#voice-hud [data-voice-mic-warning="true"]'), null)
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.zeroPcmMs, 30_000)
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.trackLabel, 'MacBook Air Microphone (Built-in)')
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.everSawNonZeroPcm, false)

    // 2. External wireless receiver ("Wireless Mic Rx (2ca3:4011)") streaming all-zero PCM from start:
    __test.stopDeepgramMic()
    const wirelessTrack = makeMockTrack({
      label: 'Wireless Mic Rx (2ca3:4011)',
      muted: false,
      enabled: true,
      readyState: 'live',
    })
    mockGetUserMedia = async () => makeMockStream([wirelessTrack])
    await __test.startDeepgramMic()

    // Before 5s (e.g. at 4s), still 'mic live':
    for (let step = 1; step <= 8; step++) {
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
      __test.runLivenessWatchdog()
    }
    assert.equal(__test.statusLabel(), 'mic live')
    assert.equal(document.querySelector('#voice-hud [data-voice-mic-warning="true"]'), null)

    // At 5s of 100% digital-zero PCM without any non-zero sample, HUD transitions to 'no sound' + 'Wireless Mic Rx · 0 audio':
    t.mock.timers.tick(1000)
    __test.workletMessage({ pcm: new Int16Array(128).buffer })
    __test.runLivenessWatchdog()
    assert.equal(__test.statusLabel(), 'no sound')
    assert.equal(__test.statusLabel().length, 8)
    assert.equal(hudVoiceState(), 'no sound')
    const warningEl = document.querySelector('#voice-hud [data-voice-mic-warning="true"]')
    assert.ok(warningEl, 'expected [data-voice-mic-warning="true"] row in #voice-hud')
    assert.equal(warningEl.textContent, 'Wireless Mic Rx · 0 audio')

    // First non-zero PCM frame immediately clears 'no sound' back to 'mic live' and removes the warning row (without waiting for 1Hz watchdog):
    t.mock.timers.tick(100)
    __test.workletMessage({ pcm: new Int16Array([0, 256, -256, 0]).buffer })
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.everSawNonZeroPcm, true)
    assert.equal(getVoiceRuntimeSummary(Date.now()).deepgram.zeroPcmMs, 0)
    assert.equal(__test.statusLabel(), 'mic live')
    assert.equal(hudVoiceState(), 'mic live')
    assert.equal(document.querySelector('#voice-hud [data-voice-mic-warning="true"]'), null)

    // 3. Mid-session wireless Tx battery death: after 15s of exact-zero PCM on a wireless receiver, warns again:
    for (let step = 1; step <= 29; step++) {
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
      __test.runLivenessWatchdog()
    }
    assert.equal(__test.statusLabel(), 'mic live') // 14s of zeroPcmMs -> not yet 15s
    t.mock.timers.tick(1000)
    __test.workletMessage({ pcm: new Int16Array(128).buffer })
    __test.runLivenessWatchdog()
    assert.equal(__test.statusLabel(), 'no sound')
    assert.equal(document.querySelector('#voice-hud [data-voice-mic-warning="true"]')?.textContent, 'Wireless Mic Rx · 0 audio')

    // 4. Non-wireless external mic (e.g. AirPods) that already produced non-zero speech does NOT false-warn at 15s of quiet gating:
    __test.stopDeepgramMic()
    const airpodsTrack = makeMockTrack({
      label: 'AirPods Pro Hands-Free',
      muted: false,
      enabled: true,
      readyState: 'live',
    })
    mockGetUserMedia = async () => makeMockStream([airpodsTrack])
    await __test.startDeepgramMic()
    __test.workletMessage({ pcm: new Int16Array([0, 512, -512, 0]).buffer })
    for (let step = 1; step <= 40; step++) {
      t.mock.timers.tick(500)
      __test.workletMessage({ pcm: new Int16Array(128).buffer })
      __test.runLivenessWatchdog()
    }
    assert.equal(__test.statusLabel(), 'mic live')
    assert.equal(document.querySelector('#voice-hud [data-voice-mic-warning="true"]'), null)
  } finally {
    __test.resetForVoiceTest()
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { PCM_BYTES_PER_SECOND, PcmBacklog } from '../src/voice-indicator.mjs'

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-backlog-clear-test',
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

function pcm(seconds) {
  return new ArrayBuffer(Math.round(seconds * PCM_BYTES_PER_SECOND))
}

function discardLines(logs) {
  return logs
    .filter(line => line.includes('discarded queued speech'))
    .map(line => JSON.parse(line.slice(line.indexOf('{'))))
}

test('PcmBacklog.clear reports and counts what it discarded', () => {
  const backlog = new PcmBacklog()
  backlog.push(1, pcm(0.5))
  backlog.push(1, pcm(0.25))
  assert.deepEqual(backlog.clear(), { frames: 2, bytes: 0.75 * PCM_BYTES_PER_SECOND })
  assert.deepEqual(backlog.clear(), { frames: 0, bytes: 0 })
  const snap = backlog.snapshot()
  assert.equal(snap.clears, 2)
  assert.equal(snap.clearedFrames, 2)
  assert.equal(snap.clearedBytes, 0.75 * PCM_BYTES_PER_SECOND)
})

test('a tap in the composer carries queued speech into the new epoch, and the log says how much', async () => {
  installBrowserGlobals()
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

    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'held words', is_final: false })
    assert.equal(__test.state().state, 'speech')

    // 1.5 s of speech is queued, waiting on the bridge.
    __test.queueBacklogFrame(pcm(1))
    __test.queueBacklogFrame(pcm(0.5))
    const before = __test.backlogSnapshot()

    __test.enterEdit({ type: 'click', isTrusted: true })

    // The rule of Nov 6 and 9 (a tap accepts the transcript and the queued
    // speech goes) is replaced. Skip, chat#11040210: never discard speech
    // because of normal user actions; "blaming the tap is blaming the user".
    // The epoch still advances, so the text lands at the cursor the tap set, and
    // the queued speech goes with it.
    assert.equal(__test.state().speechEpoch, epoch + 1)
    const after = __test.backlogSnapshot()
    assert.equal(after.frames, 2)
    assert.equal(after.bytes, 1.5 * PCM_BYTES_PER_SECOND)
    assert.equal(after.clearedFrames - before.clearedFrames, 0)
    assert.deepEqual(discardLines(__test.voiceLogs()), [])
    assert.ok(__test.voiceLogs().some(line => line.includes('carried queued speech into new epoch') && line.includes('edit: click')))
    assert.equal(__test.pendingSpeechText(), null, 'nothing was lost')
  } finally {
    __test.setRecording(false)
  }
})

test('a transcript reset that discards queued speech logs its reason; an empty clear logs nothing', async () => {
  installBrowserGlobals()
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, resetTranscript } = voice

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

    resetTranscript()
    assert.deepEqual(discardLines(__test.voiceLogs()), [])

    __test.queueBacklogFrame(pcm(0.25))
    resetTranscript()
    const lines = discardLines(__test.voiceLogs())
    assert.equal(lines.length, 1)
    assert.equal(lines[0].reason, 'reset transcript')
    assert.equal(lines[0].frames, 1)
    assert.equal(lines[0].seconds, 0.25)
  } finally {
    __test.setRecording(false)
  }
})

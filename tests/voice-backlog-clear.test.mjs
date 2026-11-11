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

test('a tap in the composer still retires queued speech, and the log says how much and why', async () => {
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

    // Skip's rule (Nov 6, Nov 9): a tap counts as accepting the transcript. The
    // epoch retires and the queued speech goes.
    assert.equal(__test.state().speechEpoch, epoch + 1)
    assert.equal(__test.backlogSnapshot().frames, 0)
    const after = __test.backlogSnapshot()
    assert.equal(after.clearedFrames - before.clearedFrames, 2)

    const [line] = discardLines(__test.voiceLogs())
    assert.deepEqual(line, {
      reason: 'edit: click',
      frames: 2,
      bytes: 1.5 * PCM_BYTES_PER_SECOND,
      seconds: 1.5,
      epoch,
    })
  } finally {
    __test.setRecording(false)
  }
})

test('a transcript reset carries held speech forward and says so; nothing is discarded', async () => {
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
    assert.deepEqual(discardLines(__test.voiceLogs()), [])
    assert.equal(__test.backlogSnapshot().frames, 1)
    const carried = __test.voiceLogs().filter(line => line.includes('carried held speech forward'))
    assert.equal(carried.length, 1)
    assert.match(carried[0], /"reason":"reset transcript"/)
    assert.match(carried[0], /"seconds":0.25/)
  } finally {
    __test.setRecording(false)
  }
})

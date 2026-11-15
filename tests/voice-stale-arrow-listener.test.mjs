import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?pw=1', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.location = dom.window.location
window.__TLDA_CONFIG__ = {
  name: 'voice-stale-arrow-listener-test', database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '',
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true,
  mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
} })
globalThis.localStorage = window.localStorage
globalThis.Event = window.Event
globalThis.KeyboardEvent = window.KeyboardEvent
globalThis.Blob = window.Blob
globalThis.MutationObserver = window.MutationObserver
globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0)
globalThis.cancelAnimationFrame = clearTimeout
const interval = globalThis.setInterval
globalThis.setInterval = (...args) => { const timer = interval(...args); timer?.unref?.(); return timer }
globalThis.BroadcastChannel = class { postMessage() {} close() {} }
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })

const voice = await import('../src/voice.mjs')
const { __test } = voice

const handle = { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) }

function composer() {
  const textarea = document.createElement('textarea')
  document.body.append(textarea)
  return textarea
}

function arrow(textarea) {
  textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
}

// The composer voice left keeps a capture-phase keydown listener unless it is
// removed with the same capture flag. An arrow key there then runs enterEdit on
// whatever voice is writing into now: the epoch advances and dictation in flight
// is dropped from a target the arrow key was never in.
function startDictationElsewhere(leave) {
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  const old = composer()
  voice.setVoiceTarget(old, handle)
  leave()
  __test.setRecording(true)
  const epoch = __test.state().speechEpoch
  __test.deepgramMessage({ type: 'transcript', epoch, text: 'words in flight', is_final: false })
  assert.equal(__test.state().state, 'speech')
  return { old, epoch }
}

test('an arrow key in the composer voice left for a note does not interrupt the note', () => {
  const edits = []
  try {
    const { old, epoch } = startDictationElsewhere(() => {
      voice.setVoiceAccumulator({ applyEdit: (...edit) => edits.push(edit), getCursor: () => 0, label: 'note' })
    })
    arrow(old)
    assert.equal(__test.state().speechEpoch, epoch)
    assert.equal(__test.state().state, 'speech')
  } finally {
    __test.setRecording(false)
  }
})

test('an arrow key in the composer voice left for <nowhere> does not reset dictation', () => {
  try {
    const { old, epoch } = startDictationElsewhere(() => voice.enterVoiceSink())
    arrow(old)
    assert.equal(__test.state().speechEpoch, epoch)
    assert.equal(__test.state().state, 'speech')
  } finally {
    __test.setRecording(false)
  }
})

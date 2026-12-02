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
    name: 'voice-interim-spacing-test',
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

// The interim is shown a word at a time on a timer; wait for the field, not a clock.
async function waitForValue(textarea, expected) {
  for (let i = 0; textarea.value !== expected && i < 300; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(textarea.value, expected)
}

// Every interim word used to set `height: auto` and read `scrollHeight`: a forced
// layout per word, and an inline height pinned over the composer's own
// `field-sizing: content`. The field sizes itself; a voice edit only writes text.
test('a voice edit writes the text and never measures or sizes the field', async () => {
  installBrowserGlobals()
  const { __test, setVoiceTarget } = await import('../src/voice.mjs')
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    let measured = 0
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get() { measured++; return 40 } })
    setVoiceTarget(textarea, { getSendTargets: () => ['fleet:test'], getAgentNames: () => ({ 'fleet:test': 'test' }) })
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'so the question is', is_final: true, speech_final: false })
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'whether it keeps up', is_final: false })
    await waitForValue(textarea, 'so the question is whether it keeps up')
    assert.equal(measured, 0, 'no scrollHeight read per edit')
    assert.equal(textarea.style.height, '', 'no inline height over the field\'s own sizing')
  } finally {
    __test.setRecording(false)
    __test.resetForVoiceTest()
  }
})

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
    name: 'voice-segment-final-test',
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

async function dictation() {
  installBrowserGlobals()
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget } = voice
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  setVoiceTarget(textarea, {
    getSendTargets: () => ['fleet:test'],
    getAgentNames: () => ({ 'fleet:test': 'test' }),
  })
  return { voice, __test, textarea, epoch: __test.state().speechEpoch }
}

// The interim is shown a word at a time on a timer; wait for the field, not a clock.
async function waitForValue(textarea, expected) {
  for (let i = 0; textarea.value !== expected && i < 300; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(textarea.value, expected)
}

test('a segment final that closes only the first clause keeps the rest of the shown interim on screen', async () => {
  const { __test, textarea, epoch } = await dictation()
  try {
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'like, abstract some of these things', is_final: false })
    await waitForValue(textarea, 'like, abstract some of these things')

    __test.deepgramMessage({ type: 'transcript', epoch, text: 'like, abstract', is_final: true, speech_final: false })
    assert.equal(textarea.value, 'like, abstract some of these things')

    __test.deepgramMessage({ type: 'transcript', epoch, text: 'some of these things.', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'like, abstract some of these things.')
  } finally {
    __test.setRecording(false)
  }
})

test('a cumulative segment final after an earlier final keeps the rest of the shown interim', async () => {
  const { __test, textarea, epoch } = await dictation()
  try {
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Alpha', is_final: true, speech_final: false })
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Alpha beta gamma', is_final: false })
    await waitForValue(textarea, 'Alpha beta gamma')

    // Deepgram restates the committed "Alpha" in the next segment final.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Alpha beta', is_final: true, speech_final: false })
    assert.equal(textarea.value, 'Alpha beta gamma')

    __test.deepgramMessage({ type: 'transcript', epoch, text: 'gamma.', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'Alpha beta gamma.')
  } finally {
    __test.setRecording(false)
  }
})

test('an utterance-ending final still clears the interim', async () => {
  const { __test, textarea, epoch } = await dictation()
  try {
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'one two three', is_final: false })
    await waitForValue(textarea, 'one two three')
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'One two.', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'One two.')
    assert.equal(__test.state().interim, '')
  } finally {
    __test.setRecording(false)
  }
})

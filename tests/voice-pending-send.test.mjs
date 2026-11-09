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
    name: 'voice-pending-send-test',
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

test('Enter during an interim shows every interim word, asks Deepgram to finalize, and sends the finished utterance', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, submitWhenVoiceFinal } = voice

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
    const controls = []
    __test.setRelaySocket({
      readyState: 1,
      bufferedAmount: 0,
      send(payload) { if (typeof payload === 'string') controls.push(JSON.parse(payload)) },
    })

    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause second clause', is_final: false })
    // The trickle has shown only the first word so far.
    assert.equal(textarea.value, 'First')

    let submitted = null
    assert.equal(submitWhenVoiceFinal(() => { submitted = textarea.value }), true)
    assert.equal(textarea.value, 'First clause second clause')
    assert.ok(controls.some(m => m.type === 'finalize'), JSON.stringify(controls))
    assert.equal(submitted, null)

    // A segment final for the first clause does not finish the utterance.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause,', is_final: true, speech_final: false })
    assert.equal(submitted, null)
    assert.equal(textarea.value, 'First clause, second clause')

    // The Finalize's answer does.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'second clause.', is_final: true, speech_final: false, from_finalize: true })
    assert.equal(submitted, 'First clause, second clause.')
  } finally {
    __test.setRecording(false)
  }
})

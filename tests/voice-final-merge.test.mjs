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
    name: 'voice-final-merge-test',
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

async function setup() {
  installBrowserGlobals()
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  const voice = await import('../src/voice.mjs')
  const { log } = await import('../src/logger.ts')
  const { __test, setVoiceTarget } = voice
  __test.resetForVoiceTest()
  __test.forceDeepgram()
  __test.setRecording(true)
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  const sent = []
  // The composer's own contract (ComposerField.submitCurrent): send the field,
  // clear it, then tell voice the message went.
  setVoiceTarget(textarea, {
    getSendTargets: () => ['fleet:test'],
    getAgentNames: () => ({ 'fleet:test': 'test' }),
    submitCurrent: (submittedText) => {
      const text = textarea.value.trim()
      if (!text) return false
      sent.push(text)
      textarea.value = ''
      voice.completeMessageSend(submittedText ?? text)
      return true
    },
  })
  __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
  const evidence = []
  const realMetric = log.metric
  log.metric = (ns, msg, data) => { if (ns === 'voice-utterance') evidence.push(data); return realMetric.call(log, ns, msg, data) }
  // Recorded shape: the bridge relays Deepgram Results as `transcript` with the
  // first alternative's text, is_final/speech_final, and the audio start/duration.
  const dg = (m) => __test.deepgramMessage({ type: 'transcript', epoch: __test.state().speechEpoch, ...m })
  const done = () => { log.metric = realMetric; __test.setRecording(false) }
  return { __test, textarea, sent, dg, evidence, done }
}
const pastEditSuppression = () => new Promise(r => setTimeout(r, 500))
const HEAD = 'I confirm, my phone works fine. I just had to'
const TAIL = 'Close the app and reopen it,'

test('interim, segment final, new interim, speech final: finals append', async () => {
  const { sent, dg, done } = await setup()
  try {
    dg({ text: 'I confirm my phone', is_final: false, start: 0, duration: 1.2 })
    dg({ text: 'I confirm, my phone works fine,', is_final: true, speech_final: false, start: 0, duration: 2.0 })
    dg({ text: 'I just had to close', is_final: false, start: 2.0, duration: 1.0 })
    dg({ text: 'I just had to close the app and reopen it, send.', is_final: true, speech_final: true, start: 2.0, duration: 2.6 })
    assert.deepEqual(sent, ['I confirm, my phone works fine, I just had to close the app and reopen it,'])
  } finally { done() }
})

test('an utterance boundary (speech_final, utterance_end) between finals: the next final appends', async () => {
  const { sent, dg, __test, done } = await setup()
  try {
    dg({ text: HEAD, is_final: true, speech_final: true, start: 0, duration: 3 })
    __test.deepgramMessage({ type: 'utterance_end', epoch: __test.state().speechEpoch })
    dg({ text: 'Close the app', is_final: false, start: 4, duration: 1 })
    dg({ text: `${TAIL} send.`, is_final: true, speech_final: true, start: 4, duration: 2 })
    assert.deepEqual(sent, [`${HEAD} ${TAIL}`])
  } finally { done() }
})

test('a relay reconnect between finals (new stream, start resets to 0): the next final appends', async () => {
  const { sent, dg, __test, done } = await setup()
  try {
    dg({ text: HEAD, is_final: true, speech_final: true, start: 0, duration: 3 })
    __test.setRelaySocket({ readyState: 1, bufferedAmount: 0, send() {} })
    __test.deepgramMessage({ type: 'status', status: 'connected', epoch: __test.state().speechEpoch })
    dg({ text: 'Close the app', is_final: false, start: 0, duration: 1 })
    dg({ text: `${TAIL} send.`, is_final: true, speech_final: true, start: 0, duration: 2 })
    assert.deepEqual(sent, [`${HEAD} ${TAIL}`])
  } finally { done() }
})

test('a tap mid-dictation with the caret at the end re-partitions and the next final appends', async () => {
  const { sent, dg, textarea, __test, done } = await setup()
  try {
    dg({ text: HEAD, is_final: true, speech_final: true, start: 0, duration: 3 })
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    __test.enterEdit('click')
    await pastEditSuppression()
    dg({ text: `${TAIL} send.`, is_final: true, speech_final: true, start: 4, duration: 2 })
    assert.deepEqual(sent, [`${HEAD} ${TAIL}`])
  } finally { done() }
})

// The 2026-11-23 iPhone specimen: he dictated the whole sentence and only its end
// was sent. A re-partition with the caret before the earlier words puts them in
// `_right`; the send word then wrote `_left` alone into the field and sent that.
test('the send word keeps dictation that sits right of the caret', async () => {
  const { sent, dg, textarea, __test, done } = await setup()
  try {
    dg({ text: HEAD, is_final: true, speech_final: true, start: 0, duration: 3 })
    textarea.setSelectionRange(0, 0)
    __test.enterEdit('click')
    await pastEditSuppression()
    dg({ text: 'Close the app', is_final: false, start: 4, duration: 1 })
    dg({ text: `${TAIL} send.`, is_final: true, speech_final: true, start: 4, duration: 2 })
    assert.equal(sent.length, 1)
    assert.ok(sent[0].includes(HEAD), `sent ${JSON.stringify(sent[0])} lost ${JSON.stringify(HEAD)}`)
    assert.ok(sent[0].includes(TAIL), `sent ${JSON.stringify(sent[0])}`)
  } finally { done() }
})

test('a send produces one voice-utterance record: the finals with start/duration, and the composer text', async () => {
  const { sent, dg, evidence, __test, done } = await setup()
  try {
    dg({ text: HEAD, is_final: true, speech_final: false, start: 0.5, duration: 3.1 })
    dg({ text: `${TAIL} send.`, is_final: true, speech_final: true, start: 3.6, duration: 2.2 })
    assert.equal(sent.length, 1)
    assert.equal(evidence.length, 1)
    const record = evidence[0]
    assert.deepEqual(record.finals.map(f => [f.text, f.start, f.duration, f.speechFinal]), [
      [HEAD, 0.5, 3.1, false],
      [`${TAIL} send.`, 3.6, 2.2, true],
    ])
    assert.equal(record.composerText, sent[0])
    assert.ok(typeof record.tabId === 'string' || record.tabId === undefined)
    // The next message starts its own record. Fresh speech is announced first, which
    // is what ends the previous message's carry.
    __test.deepgramMessage({ type: 'utterance_end', epoch: __test.state().speechEpoch })
    __test.deepgramMessage({ type: 'speech_started', epoch: __test.state().speechEpoch })
    dg({ text: 'Next one, send.', is_final: true, speech_final: true, start: 7, duration: 1 })
    assert.equal(evidence.length, 2)
    assert.deepEqual(evidence[1].finals.map(f => f.text), ['Next one, send.'])
  } finally { done() }
})

test('the /api/log sink retains voice-utterance records in the audience evidence pool', async () => {
  const { createClientLogHandler } = await import('../server/lib/client-log-sink.mjs')
  const appended = []
  const handler = createClientLogHandler({
    clientLogFile: '/dev/null',
    append: async () => {},
    evidenceStore: { appendLive: async (row) => { appended.push(row) } },
    resolveAudience: async () => 'human',
    log: { log() {} },
  })
  let status = 200, body = null
  const res = { status(c) { status = c; return this }, json(b) { body = b; return this } }
  await handler({ body: { ns: 'voice-utterance', msg: 'voice utterance sent', data: { finals: [{ text: 'hi', start: 0, duration: 1 }], composerText: 'hi' } } }, res)
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(appended.length, 1)
  assert.equal(appended[0].audience, 'human')
  assert.match(appended[0].text, /"ns":"voice-utterance"/)
})

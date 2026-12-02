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
    name: 'voice-replay-grown-test',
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

test('Deepgram user edit accepts current transcript as-is and delivers the interrupted utterance at the cursor', async () => {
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
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'like Alyssa,',
      is_final: true,
    })
    assert.equal(textarea.value, 'like Alyssa,')

    // User types 'yo' — accepts current transcript as-is and advances speechEpoch
    textarea.value = 'like Alyssa,yo'
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'insertText', data: 'y' })
    __test.enterEdit({ type: 'input', isTrusted: true, inputType: 'insertText', data: 'o' })

    const nextEpoch = __test.state().speechEpoch
    assert.equal(nextEpoch, epoch + 1)

    // A result still stamped with the old epoch is stale and is not written.
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'stale words',
      is_final: true,
      speech_final: true,
    })
    assert.equal(textarea.value, 'like Alyssa,yo')

    // The rule of Nov 6 (an edit retires the interrupted utterance's trailing
    // speech) is replaced. Skip, chat#11040210: never discard speech because of
    // normal user actions. The bridge stamps the utterance it was finishing with
    // the edit's epoch, and its words land at the cursor, even mid-typing.
    __test.deepgramMessage({
      type: 'transcript',
      epoch: nextEpoch,
      text: 'like, vile behavior',
      is_final: false,
    })
    __test.deepgramMessage({
      type: 'transcript',
      epoch: nextEpoch,
      text: 'This is just, like, vile behavior.',
      is_final: true,
      speech_final: true,
    })
    assert.match(textarea.value, /^like Alyssa,yo ?This is just, like, vile behavior\.$/)
    assert.equal(__test.state().speechEpoch, nextEpoch, 'no further epoch is retired')
  } finally {
    __test.setRecording(false)
  }
})

test('Deepgram eventless textarea echo cannot replay the interim on final', async () => {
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
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'alpha',
      is_final: true,
      speech_final: false,
    })
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'beta',
      is_final: false,
      speech_final: false,
    })

    assert.equal(textarea.value, 'alpha beta')

    __test.enterEdit()
    assert.equal(__test.state().state, 'speech')

    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'beta',
      is_final: true,
      speech_final: false,
    })

    assert.equal(textarea.value, 'alpha beta')
    assert.doesNotMatch(textarea.value, /betabeta|beta beta/)
  } finally {
    __test.setRecording(false)
  }
})

test('Deepgram prefix-interim restatement and final echo do not duplicate committed sentence', async () => {
  installBrowserGlobals()
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, stripCommittedEchoPrefix } = voice

  const committed = "here i'm gonna give you a fucking project"
  assert.equal(stripCommittedEchoPrefix("Here. I'm gonna give you", committed), null)
  assert.equal(stripCommittedEchoPrefix("Here. I'm gonna give you a fucking project.", committed), null)
  assert.deepEqual(
    stripCommittedEchoPrefix("Here. I'm gonna give you a fucking project. Hello.", committed),
    { text: 'Hello.', dropped: 8 },
  )
  assert.deepEqual(
    stripCommittedEchoPrefix("Here. I'm gonna ask you something", committed),
    { text: "Here. I'm gonna ask you something", dropped: 0 },
  )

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
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: "Here. I'm gonna give you a fucking project.",
      is_final: true,
      speech_final: false,
    })
    assert.equal(textarea.value, "Here. I'm gonna give you a fucking project.")

    // UtteranceEnd arrives between clauses
    __test.deepgramMessage({ type: 'utterance_end', epoch })

    // Deepgram restates a 5-word prefix of the 8-word committed final, then the full 8 words, then finalizes it again
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: "Here. I'm gonna give you",
      is_final: false,
      speech_final: false,
    })
    assert.equal(textarea.value, "Here. I'm gonna give you a fucking project.")

    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: "Here. I'm gonna give you a fucking project.",
      is_final: false,
      speech_final: false,
    })
    assert.equal(textarea.value, "Here. I'm gonna give you a fucking project.")

    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: "Here. I'm gonna give you a fucking project.",
      is_final: true,
      speech_final: false,
    })
    assert.equal(textarea.value, "Here. I'm gonna give you a fucking project.")
  } finally {
    __test.setRecording(false)
  }
})

test('Deepgram final that restates committed final with continuation strips the committed prefix', async () => {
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
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'Cool.',
      is_final: true,
      speech_final: false,
    })
    assert.equal(textarea.value, 'Cool.')

    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'Cool. I love it',
      is_final: false,
      speech_final: false,
    })
    __test.deepgramMessage({
      type: 'transcript',
      epoch,
      text: 'Cool. I love it.',
      is_final: true,
      speech_final: true,
    })
    assert.equal(textarea.value, 'Cool. I love it.')
  } finally {
    __test.setRecording(false)
  }
})

// Held speech — audio captured while the recognizer gate is shut or the socket is
// backed up — is speech Skip has said and not yet seen. These tests pin the paths
// where it used to be held and then thrown away instead of sent: a send, an editor
// taking focus, and a recognizer error nobody recovered from. And the mark that
// shows it in the field he is dictating into.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { PCM_BYTES_PER_SECOND } from '../src/voice-indicator.mjs'

function installBrowserGlobals() {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://example.test/?pw=1',
    pretendToBeVisual: true,
  })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.location = dom.window.location
  dom.window.__TLDA_CONFIG__ = {
    name: 'voice-held-speech-test',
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
  globalThis.BroadcastChannel = class { postMessage() {} close() {} }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  globalThis.WebSocket = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }
  return dom
}

const chatHandle = {
  getSendTargets: () => ['fleet:test'],
  getAgentNames: () => ({ 'fleet:test': 'test' }),
}

function pcm(seconds) {
  return new ArrayBuffer(Math.round(seconds * PCM_BYTES_PER_SECOND))
}

// A relay socket that records what the client sends: control messages as parsed
// JSON, audio frames as their byte length.
function relay() {
  const sent = []
  return {
    sent,
    readyState: 1,
    bufferedAmount: 0,
    send(payload) {
      if (typeof payload === 'string') sent.push(JSON.parse(payload))
      else sent.push({ audioBytes: payload.byteLength ?? payload.length })
    },
    close() {},
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// Timers stretch on a loaded machine; wait for the condition, not for a guess at it.
async function until(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) return false
    await wait(20)
  }
  return true
}

async function setup() {
  installBrowserGlobals()
  const voice = await import('../src/voice.mjs')
  voice.__test.resetForVoiceTest()
  voice.__test.forceDeepgram()
  voice.__test.setRecording(true)
  const textarea = document.createElement('textarea')
  document.body.appendChild(textarea)
  voice.setVoiceTarget(textarea, chatHandle)
  return { voice, __test: voice.__test, textarea }
}

test('a send with speech still held waits for it, and never deletes it', async () => {
  const { voice, __test, textarea } = await setup()
  try {
    const ws = relay()
    __test.setRelaySocket(ws)
    // The socket backs up (an overloaded relay): his next 1.5 s go to the backlog.
    ws.bufferedAmount = 1 << 20
    assert.equal(__test.sendAudioChunk(pcm(1)), true)
    assert.equal(__test.sendAudioChunk(pcm(0.5)), true)
    assert.equal(__test.backlogSnapshot().frames, 2)

    // Enter: the held speech is not text yet, so the send waits instead of going out
    // without it.
    let submitted = 0
    assert.equal(voice.submitWhenVoiceFinal(() => { submitted++ }), true)
    assert.equal(submitted, 0)

    // The send goes (here, directly, as the backstop would): the held audio is not
    // discarded — it moves to the new epoch, to be transcribed into the next message.
    const epoch = __test.state().speechEpoch
    voice.completeMessageSend('')
    assert.equal(__test.state().speechEpoch, epoch + 1)
    assert.equal(__test.backlogSnapshot().frames, 2)
    assert.equal(__test.voiceLogs().filter(line => line.includes('discarded queued speech')).length, 0)
    assert.equal(textarea.value, '')
  } finally {
    __test.setRecording(false)
  }
})

test('without held speech or an unfinished interim, Enter sends at once', async () => {
  const { voice, __test } = await setup()
  try {
    __test.setRelaySocket(relay())
    assert.equal(voice.submitWhenVoiceFinal(() => {}), false)
  } finally {
    __test.setRecording(false)
  }
})

test('the tail Deepgram finalizes after a send lands instead of being dropped as an edit', async () => {
  const { voice, __test, textarea } = await setup()
  try {
    __test.setRelaySocket(relay())
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'first message', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'first message')
    textarea.value = ''
    voice.completeMessageSend('first message')
    // Words he said just before Enter, finalized by the bridge's Finalize and carried
    // on the previous epoch: new words, not part of what was sent.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'and one more thing', is_final: true, speech_final: true, from_finalize: true })
    assert.equal(textarea.value, 'and one more thing')
  } finally {
    __test.setRecording(false)
  }
})

test('a tap still accepts the transcript as is: held speech goes, and it is not reported as lost', async () => {
  const { __test } = await setup()
  try {
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'held words', is_final: false })
    __test.queueBacklogFrame(pcm(1))
    __test.enterEdit({ type: 'click', isTrusted: true })
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.equal(__test.voiceLogs().filter(line => line.includes('speech lost')).length, 0)
  } finally {
    __test.setRecording(false)
  }
})

test('an editor taking the voice keeps recording and advances once; what was spoken into the composer stays there', async () => {
  const { voice, __test, textarea } = await setup()
  try {
    textarea.getBoundingClientRect = () => ({ left: 10, top: 10, right: 410, bottom: 60, width: 400, height: 50 })
    __test.setRelaySocket(relay())
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'words for the composer', is_final: false })
    __test.queueBacklogFrame(pcm(0.5))

    let doc = ''
    const recordingChanges = []
    const off = voice.onRecordingChange(v => recordingChanges.push(v))
    voice.setVoiceAccumulator({
      label: 'editor',
      getCursor: () => doc.length,
      applyEdit: (from, to, insert) => { doc = doc.slice(0, from) + insert + doc.slice(to) },
    })
    off()
    assert.deepEqual(recordingChanges, [])
    assert.equal(__test.state().recording, true)
    assert.equal(__test.state().speechEpoch, epoch + 1)

    // The words already shown stay in the composer, every one of them.
    assert.equal(textarea.value, 'words for the composer')
    // Held audio was spoken into the composer: it does not move to the editor. It is
    // dropped, and the loss is shown on the composer.
    assert.equal(__test.backlogSnapshot().frames, 0)
    const mark = document.querySelector('.voice-held-mark')
    assert.match(mark.textContent, /0\.5s of speech lost/)
    assert.equal(mark.style.left, `${Math.max(12, 410 - (mark.offsetWidth || 0) - 6)}px`)
    // The late final for the composer's utterance does not land in the editor.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'words for the composer today', is_final: true, speech_final: true })
    assert.equal(doc, '')
    // Speech spoken into the editor does.
    __test.deepgramMessage({ type: 'transcript', epoch: epoch + 1, text: 'editor words', is_final: true, speech_final: true })
    assert.equal(doc, 'editor words')
  } finally {
    __test.setRecording(false)
  }
})

test('switching composers does not carry speech from one message to another', async () => {
  const { voice, __test, textarea } = await setup()
  try {
    __test.setRelaySocket(relay())
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'for agent A', is_final: false })
    __test.queueBacklogFrame(pcm(1))
    const other = document.createElement('textarea')
    document.body.appendChild(other)
    voice.setVoiceTarget(other, { getSendTargets: () => ['fleet:other'], getAgentNames: () => ({ 'fleet:other': 'other' }) })
    assert.equal(__test.backlogSnapshot().frames, 0)
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'for agent A, finished', is_final: true, speech_final: true })
    assert.equal(other.value, '')
    assert.equal(textarea.value, 'for agent A')
  } finally {
    __test.setRecording(false)
  }
})

test('after a recognizer error the client holds his speech, asks nothing, and flushes it on epoch_ready', async () => {
  const { __test } = await setup()
  try {
    const ws = relay()
    __test.setRelaySocket(ws)
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'epoch_error', epoch, reason: 'connect-failed' })
    __test.deepgramMessage({ type: 'status', status: 'error', epoch })
    // While the bridge redials (its job), his speech is held, not sent into a dead recognizer.
    __test.sendAudioChunk(pcm(0.5))
    assert.equal(__test.backlogSnapshot().frames, 1)
    assert.equal(ws.sent.filter(m => m.audioBytes).length, 0)
    await wait(50)
    assert.equal(ws.sent.filter(m => m.type === 'start').length, 0, 'the client does not retry for the bridge')

    __test.deepgramMessage({ type: 'epoch_ready', epoch })
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.equal(ws.sent.filter(m => m.audioBytes).length, 1)
  } finally {
    __test.setRecording(false)
  }
})

test('held speech shows in the field as a growing mark, and loss shows as loss', async () => {
  const { __test, textarea } = await setup()
  try {
    textarea.getBoundingClientRect = () => ({ left: 10, top: 10, right: 410, bottom: 60, width: 400, height: 50 })
    const ws = relay()
    __test.setRelaySocket(ws)
    ws.bufferedAmount = 1 << 20
    __test.sendAudioChunk(pcm(1))
    const mark = document.querySelector('.voice-held-mark')
    assert.ok(mark, 'mark exists')
    assert.equal(mark.style.display, 'block')
    assert.match(mark.textContent, /^·{2} holding 1\.0s$/)
    // It grows with the time held.
    __test.sendAudioChunk(pcm(1))
    assert.ok(await until(() => /^·{4} holding 2\.0s$/.test(mark.textContent)), mark.textContent)
    assert.equal(textarea.value, '', 'the mark is never text in the field')

    // Socket drains: the held audio is sent and the mark goes.
    ws.bufferedAmount = 0
    __test.sendAudioChunk(pcm(0.1))
    assert.equal(__test.backlogSnapshot().frames, 0)
    assert.ok(await until(() => mark.style.display === 'none'))

    // The bridge reports it lost queued audio: that shows, with how much.
    __test.deepgramMessage({ type: 'epoch_loss', epoch: __test.state().speechEpoch, queuedBytes: 3 * PCM_BYTES_PER_SECOND, reason: 'connect-failed' })
    assert.equal(mark.style.display, 'block')
    assert.match(mark.textContent, /3\.0s of speech lost/)
  } finally {
    __test.setRecording(false)
  }
})

test('a relay drop keeps the words on screen: the next transcript appends instead of replacing them', async () => {
  const { __test, textarea } = await setup()
  try {
    __test.setRelaySocket(relay())
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'The quick brown fox.', is_final: true, speech_final: true })
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Then it runs into the forest', is_final: false })
    // The recognizer that would finalize the interim is gone with the socket. Losing it
    // shows every interim word at once (no waiting on the trickle) and keeps them.
    __test.relayLost()
    assert.equal(textarea.value, 'The quick brown fox. Then it runs into the forest')
    // After the reconnect, held audio transcribes as a fresh utterance.
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'and finds a small house.', is_final: true, speech_final: true })
    assert.equal(textarea.value, 'The quick brown fox. Then it runs into the forest and finds a small house.')
  } finally {
    __test.setRecording(false)
  }
})

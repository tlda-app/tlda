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
    name: 'voice-retarget-flush-test',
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

// Switching targets while recording reconnects the relay; this socket never opens.
class InertSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  bufferedAmount = 0
  send() {}
  close() { this.readyState = 3 }
}

const chatHandle = {
  getSendTargets: () => ['fleet:test'],
  getAgentNames: () => ({ 'fleet:test': 'test' }),
}

function noteSink() {
  const sink = { text: '' }
  sink.accumulator = {
    label: 'note',
    getCursor: () => sink.text.length,
    applyEdit: (from, to, insert) => { sink.text = sink.text.slice(0, from) + insert + sink.text.slice(to) },
  }
  return sink
}

test('switching from a voice note to a chat puts every pending interim word in the note first', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = InertSocket
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, setVoiceAccumulator } = voice
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    const note = noteSink()
    setVoiceAccumulator(note.accumulator)
    __test.setRecording(true)
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause second clause', is_final: false })
    assert.equal(note.text, 'First')

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    setVoiceTarget(textarea, chatHandle)
    assert.equal(note.text, 'First clause second clause')
    assert.equal(textarea.value, '')
  } finally {
    __test.setRecording(false)
  }
})

test('switching from a chat to a voice note puts every pending interim word in the chat first', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = InertSocket
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget, setVoiceAccumulator } = voice
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    setVoiceTarget(textarea, chatHandle)
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause second clause', is_final: false })
    assert.equal(textarea.value, 'First')

    const note = noteSink()
    setVoiceAccumulator(note.accumulator)
    assert.equal(textarea.value, 'First clause second clause')
    assert.equal(note.text, '')
  } finally {
    __test.setRecording(false)
  }
})

test('switching from one chat to another puts every pending interim word in the first chat', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = InertSocket
  const voice = await import('../src/voice.mjs')
  const { __test, setVoiceTarget } = voice
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    __test.setRecording(true)
    const first = document.createElement('textarea')
    const second = document.createElement('textarea')
    document.body.append(first, second)
    setVoiceTarget(first, chatHandle)
    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'First clause second clause', is_final: false })
    assert.equal(first.value, 'First')

    setVoiceTarget(second, chatHandle)
    assert.equal(first.value, 'First clause second clause')
    assert.equal(second.value, '')
  } finally {
    __test.setRecording(false)
  }
})

test('recording to a document keeps speech through focus changes and chat sends, including the word send', async () => {
  installBrowserGlobals()
  globalThis.WebSocket = InertSocket
  const voice = await import('../src/voice.mjs')
  const { __test } = voice
  let release
  let transcript = ''
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    release = voice.setRecordingDocumentTarget({ label: 'transcript.md', append: words => { transcript += words } })
    __test.setRecording(true)
    const epoch = __test.state().speechEpoch
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    voice.setVoiceTarget(textarea, chatHandle)
    voice.setVoiceAccumulator(noteSink().accumulator)
    voice.notifyAccumulatorCursorMoved()
    voice.completeMessageSend('a typed chat message')
    voice.resetTranscript()
    voice.clearLastInterim()
    assert.equal(__test.state().speechEpoch, epoch)
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Keep these words and send', is_final: true })
    assert.match(transcript, /Keep these words and send/)
    assert.equal(textarea.value, '')
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'last unfinished words', is_final: false })
    release()
    release = null
    assert.match(transcript, /last unfinished words/)
    voice.setVoiceTarget(textarea, chatHandle)
    assert.notEqual(__test.state().speechEpoch, epoch)
  } finally {
    release?.()
    __test.setRecording(false)
  }
})

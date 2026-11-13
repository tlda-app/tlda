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
  const { __test, completeMessageSend, setRecordingDocumentTarget, setVoiceAccumulator, setVoiceTarget } = voice
  try {
    __test.resetForVoiceTest()
    __test.forceDeepgram()
    const recorded = []
    const first = document.createElement('textarea')
    const second = document.createElement('textarea')
    document.body.append(first, second)
    setVoiceTarget(first, chatHandle)

    const session = setRecordingDocumentTarget({
      label: 'transcript.md',
      append: (text) => recorded.push(text),
    })
    assert.equal(__test.state().targetLabel, 'transcript.md')

    const epoch = __test.state().speechEpoch
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'Click the send button', is_final: true, speech_final: true })
    setVoiceTarget(second, chatHandle)
    const note = noteSink()
    setVoiceAccumulator(note.accumulator)
    completeMessageSend('typed chat message')
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'after moving focus', is_final: true, speech_final: true })
    __test.deepgramMessage({ type: 'transcript', epoch, text: 'final pending words', is_final: false })
    session.stop()

    assert.deepEqual(recorded, ['Click the send button', 'after moving focus', 'final pending words'])
    assert.equal(first.value, '')
    assert.equal(second.value, '')
    assert.equal(note.text, '')
  } finally {
    __test.setRecording(false)
  }
})

test('createTranscriptDocument saves the transcript into project documentRoots and refuses overwrite unless reuse is set', async () => {
  installBrowserGlobals()
  const requests = []
  let files = []
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url), 'https://example.test')
    const method = (init.method || 'GET').toUpperCase()
    const body = init.body ? JSON.parse(String(init.body)) : null
    requests.push({ method, pathname: parsed.pathname, body })
    if (method === 'GET' && parsed.pathname === '/api/projects/demo/source-files') {
      return {
        ok: true,
        json: async () => ({ sourceRevision: 'rev-1', files: [...files] }),
      }
    }
    if (method === 'POST' && parsed.pathname === '/api/projects/demo/source-room/files') {
      for (const entry of body.files || []) {
        files.push({ path: entry.path, content: entry.content })
      }
      return {
        ok: true,
        json: async () => ({ ok: true, revision: 'rev-2' }),
      }
    }
    if (method === 'GET' && parsed.pathname === '/source/demo/transcript.md') {
      return {
        ok: true,
        headers: { get: (h) => (h === 'X-TLDA-Source-Revision' ? 'rev-2' : null) },
        text: async () => files.find((f) => f.path === 'transcript.md')?.content || '',
      }
    }
    if (method === 'POST' && parsed.pathname === '/api/projects/demo/parts') {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          kind: 'project-document',
          live: true,
          project: 'demo',
          projectPath: body.sourcePath,
          outputFile: 'transcript.html',
        }),
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${parsed.pathname}`)
  }

  const { createTranscriptDocument } = await import('../src/recording/transcriptDocument.ts')
  const created = await createTranscriptDocument('demo', 'transcript', '# Lecture Notes\n')
  assert.equal(created, 'transcript.md')
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.pathname}`),
    [
      'GET /api/projects/demo/source-files',
      'POST /api/projects/demo/source-room/files',
      'GET /source/demo/transcript.md',
      'POST /api/projects/demo/parts',
    ],
  )
  assert.equal(requests[1].body.expectedRevision, 'rev-1')
  assert.deepEqual(requests[3].body, { sourcePath: 'transcript.md', title: 'transcript.md' })

  await assert.rejects(
    () => createTranscriptDocument('demo', 'transcript.md', '# Overwrite attempt\n', false),
    /transcript\.md already exists\. Choose another filename\./,
  )
  assert.equal(files[0].content, '# Lecture Notes\n')

  requests.length = 0
  const reused = await createTranscriptDocument('demo', 'transcript.md', '# Ignored on reuse\n', true)
  assert.equal(reused, 'transcript.md')
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.pathname}`),
    [
      'GET /api/projects/demo/source-files',
      'POST /api/projects/demo/parts',
    ],
  )
  assert.equal(files[0].content, '# Lecture Notes\n')
})

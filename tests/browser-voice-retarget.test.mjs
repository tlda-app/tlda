import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/?pw=1', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.location = dom.window.location
window.__TLDA_CONFIG__ = {
  name: 'voice-retarget-test', database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '',
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  userAgent: 'Version/26.4 Safari/605.1.15', maxTouchPoints: 0, sendBeacon: () => true,
  mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
} })
globalThis.localStorage = window.localStorage
globalThis.Event = window.Event
globalThis.Blob = window.Blob
globalThis.MutationObserver = window.MutationObserver
globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0)
globalThis.cancelAnimationFrame = clearTimeout
const interval = globalThis.setInterval
globalThis.setInterval = (...args) => { const timer = interval(...args); timer.unref(); return timer }
globalThis.BroadcastChannel = class { postMessage() {} close() {} }
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
const recognizers = []
window.SpeechRecognition = class {
  constructor() { recognizers.push(this); this.started = false; this.stops = 0 }
  start() { this.started = true }
  stop() { this.stops++; this.started = false }
  abort() { this.started = false }
  end() { this.onend?.() }
  result(text) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] }) }
}
const voice = await import('../src/voice.mjs')
const target = () => {
  const textarea = document.createElement('textarea')
  document.body.append(textarea)
  return textarea
}
async function start() {
  voice.stopRecording()
  voice.__test.resetForVoiceTest()
  await voice.setBackend('chrome')
  const textarea = target()
  voice.setVoiceTarget(textarea, null)
  voice.toggleRecording()
  await new Promise(resolve => setTimeout(resolve, 350))
  return { textarea, recognizer: recognizers.at(-1) }
}

test('switching chats retires Browser recognition and accepts speech only in the new chat', async () => {
  const { textarea: oldTarget, recognizer } = await start()
  recognizer.result('first chat')
  assert.equal(oldTarget.value, 'first chat')
  const newTarget = target()
  voice.setVoiceTarget(newTarget, null)
  assert.equal(recognizer.stops, 1)
  recognizer.result('stale words')
  assert.equal(newTarget.value, '')
  recognizer.end()
  const replacement = recognizers.at(-1)
  assert.notEqual(replacement, recognizer)
  assert.equal(replacement.started, true)
  replacement.result('second chat')
  assert.equal(newTarget.value, 'second chat')
  assert.equal(oldTarget.value, 'first chat')
  voice.setVoiceTarget(newTarget, null)
  assert.equal(replacement.stops, 0, 'focusing the same textarea keeps its recognizer')
  voice.stopRecording()
})

test('resetting the transcript restarts Browser recognition for the new epoch', async () => {
  const { textarea, recognizer } = await start()
  voice.resetTranscript()
  recognizer.end()
  const replacement = recognizers.at(-1)
  assert.notEqual(replacement, recognizer)
  replacement.result('after reset')
  assert.equal(textarea.value, 'after reset')
  voice.stopRecording()
})

test('a pending Deepgram selection cannot override a newer Browser or Off choice', async () => {
  for (const choice of ['chrome', '']) {
    voice.stopRecording()
    await voice.setBackend('chrome')
    let finish
    globalThis.fetch = () => new Promise(resolve => { finish = resolve })
    const pending = voice.setBackend('deepgram-sdk')
    await voice.setBackend(choice)
    finish({ json: async () => ({ directUrl: 'wss://example.test/voice' }) })
    await pending
    assert.equal(voice.getBackend(), choice || 'none')
    assert.equal(voice.isRecording(), false)
  }
})

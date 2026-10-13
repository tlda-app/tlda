import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { captureRecordingTranscript } from '../src/recording/recordingTranscript.ts'

test('sticky capture reuses active voice output without copying author text or starting another service', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/', pretendToBeVisual: true })
  globalThis.window = dom.window; globalThis.document = dom.window.document; globalThis.location = dom.window.location
  globalThis.localStorage = dom.window.localStorage; globalThis.Event = dom.window.Event
  globalThis.MutationObserver = dom.window.MutationObserver
  dom.window.__TLDA_CONFIG__ = { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '' }
  let serviceStarts = 0, micStarts = 0
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Chrome', maxTouchPoints: 0, sendBeacon: () => true,
    mediaDevices: { getUserMedia: async () => { micStarts++; throw Error('Unexpected microphone request') } } } })
  globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0)
  globalThis.cancelAnimationFrame = clearTimeout
  globalThis.BroadcastChannel = class { postMessage() {} close() {} }
  globalThis.fetch = async () => { serviceStarts++; throw Error('Unexpected service request') }
  const interval = globalThis.setInterval
  globalThis.setInterval = (...args) => { const timer = interval(...args); timer.unref(); return timer }
  const voice = await import('../src/voice.mjs')
  voice.__test.resetForVoiceTest(); voice.__test.forceDeepgram(); voice.__test.setRecording(true)
  const ta = document.createElement('textarea'); ta.value = 'Authored prose. '; document.body.appendChild(ta)
  ta.setSelectionRange(ta.value.length, ta.value.length)
  voice.setVoiceTarget(ta, { getSendTargets: () => [], getAgentNames: () => ({}) })
  const c = captureRecordingTranscript(100, voice.subscribeRecordingTranscript, 0)
  const event = { type: 'transcript', epoch: voice.getSpeechEpoch(), text: 'New speech.', is_final: true,
    words: [{ id: 'audio:1', text: 'New speech.', startMs: 150, endMs: 200 }] }
  voice.__test.deepgramMessage(event)
  assert.equal(ta.value, 'Authored prose. New speech.')
  assert.equal(c.snapshot().segments.map(s => s.text).join(' '), 'New speech.')
  voice.__test.deepgramMessage(event)
  assert.equal(ta.value, 'Authored prose. New speech.')
  assert.equal(c.snapshot().segments.length, 1)
  c.cancel()
  assert.equal(voice.isRecording(), true, 'releasing a sticky must leave the existing voice session running')
  assert.equal(micStarts, 0)
  assert.equal(serviceStarts, 0)
  voice.__test.setRecording(false)
  dom.window.close()
  globalThis.setInterval = interval
})

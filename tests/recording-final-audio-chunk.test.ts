import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Probe the production recorder's stop boundary. The device and delivery are
// substituted; this does not identify what a particular browser encoded.
registerHooks({ load(url, context, next) {
  const module = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
  if (url.includes('/tldraw/dist') || url.includes('/tldraw/src/index')) return module('export const getSnapshot = () => ({})')
  if (url.endsWith('/src/logger.ts')) return module('export const log = { info() {}, error() {} }')
  if (url.endsWith('/src/shapes/fleet-utils.ts')) return module('export const FLEET_SHAPE_TYPES = new Set()')
  if (url.endsWith('/src/recording/draftOutbox.ts')) return module(`
    export const discardDraft = async () => {};
    export const persistDraftCheckpoint = async () => {};
    export const retryPendingDrafts = async () => {};
    export const persistAndDeliverDraft = async (doc, id, meta, audio) => { globalThis.recorderUploads.push({doc, id, meta, audio}) };
  `)
  return next(url, context)
} })

test('stop waits for the last dataavailable event and uploads its bytes with every earlier chunk', async () => {
  const uploads: Array<{ audio: Blob }> = []
  class MediaRecorderStub {
    static latest: MediaRecorderStub
    static isTypeSupported() { return true }
    state = 'inactive'; mimeType = 'audio/webm'
    ondataavailable: ((event: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    constructor() { MediaRecorderStub.latest = this }
    start() { this.state = 'recording' }
    stop() { this.state = 'inactive' } // The browser queues events after stop() returns.
  }
  const track = Object.assign(new EventTarget(), { stop() {} })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
  } })
  Object.assign(globalThis, { MediaRecorder: MediaRecorderStub, recorderUploads: uploads })
  const { startRecording, stopRecording } = await import('../src/recording/recorder')
  const token = await startRecording(null, 'course', { alongside: true, userInitiated: true })
  assert.ok(token)
  const media = MediaRecorderStub.latest
  media.ondataavailable!({ data: new Blob(['earlier-']) })
  const completion = stopRecording(token)
  await Promise.resolve()
  assert.equal(uploads.length, 0, 'returning from MediaRecorder.stop() cannot trigger an early upload')
  media.ondataavailable!({ data: new Blob(['final-tail']) })
  await Promise.resolve()
  assert.equal(uploads.length, 0, 'the recorder must still await the stop event')
  media.onstop!()
  assert.ok(await completion)
  assert.equal(uploads.length, 1)
  assert.equal(await uploads[0].audio.text(), 'earlier-final-tail')
})

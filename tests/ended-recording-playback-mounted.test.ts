import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Exercise the production hook and RAF clock. Substitute its document/HTTP
// boundaries, not its segment assembly, audio synchronizer or playback clock.
registerHooks({ load(url, context, next) {
  const module = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
  if (url.endsWith('/src/recording/docViewPlayback.ts')) return module(`
    export { parseRecordingRef } from './timeControls.ts';
    export const documentShapeUtils = () => [];
    export const frozenPlaybackStore = () => ({});
  `)
  if (url.endsWith('/src/recording/recordingApi.ts')) return module(`
    export const getRecording = async (_, id) => globalThis.playbackHarness.recordings[id];
    export const recordingAudioUrl = (_, id) => '/audio/' + id;
  `)
  if (url.endsWith('/src/recording/recorder.ts')) return module('export const noteParentJump = () => {}')
  if (url.endsWith('/src/shapes/fleet-utils.ts')) return module('export const FLEET_SHAPE_TYPES = new Set()')
  if (url.endsWith('/src/classroom/privateTransport.ts')) return module('export const privateCredentials = () => "same-origin"')
  return next(url, context)
} })

test('production RAF finishes a short-audio chain without replaying it or rewinding the playhead', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://classroom.test/' })
  let now = 0
  let frameId = 0
  const frames = new Map<number, FrameRequestCallback>()
  class Audio {
    time = 0; duration = 1.98; paused = true; ended = false; readyState = 4
    muted = false; starts = 0; src = ''; preload = ''; crossOrigin = null
    get currentTime() { return this.time }
    set currentTime(value: number) { this.time = value; this.ended = false }
    play() {
      this.starts++
      if (this.ended) this.currentTime = 0
      this.ended = false; this.paused = false
      return Promise.resolve()
    }
    pause() { this.paused = true }
  }
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, Audio,
    requestAnimationFrame: (fn: FrameRequestCallback) => { frames.set(++frameId, fn); return frameId },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    playbackHarness: { recordings: {
      earlier: { id: 'earlier', duration_ms: 30202, audioMime: 'audio/webm', events: [] },
      tail: { id: 'tail', duration_ms: 3428, audioMime: 'audio/webm', events: [], prelude: { recordingId: 'earlier', untilMs: 30202 } },
    } },
  })
  const originalNow = Object.getOwnPropertyDescriptor(performance, 'now')
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useDocViewPlayback } = await import('../src/recording/useDocViewPlayback')
  let playback!: ReturnType<typeof useDocViewPlayback>
  function Harness() { playback = useDocViewPlayback('course', 'draft:tail'); return null }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    if (originalNow) Object.defineProperty(performance, 'now', originalNow)
    else Reflect.deleteProperty(performance, 'now')
    dom.window.close()
  })
  await act(async () => root.render(createElement(Harness)))
  assert.equal(playback.loadError, null)
  assert.equal(playback.duration, 33630)
  const audio = new Audio()
  playback.attachAudio(audio as unknown as HTMLAudioElement)
  await act(async () => playback.scrub(30267))
  await act(async () => playback.play())
  assert.equal(audio.paused, false, 'positive control: Play starts the active final segment')
  const starts = audio.starts
  audio.time = 1.98; audio.ended = true; audio.paused = true
  let previous = playback.currentMs
  for (const elapsed of [1915, 1931, 2300, 2800, 3363]) {
    now = elapsed
    const pending = [...frames.values()]
    frames.clear()
    await act(async () => { for (const fn of pending) fn(now) })
    assert.ok(playback.currentMs >= previous, `playhead rewound: ${previous} → ${playback.currentMs}`)
    previous = playback.currentMs
  }
  assert.equal(audio.starts, starts, 'RAF does not restart the ended track')
  assert.equal(playback.currentMs, playback.duration)
  assert.equal(playback.playing, false, 'the remaining ink interval finishes and stops')
  await act(async () => playback.scrub(30702))
  assert.equal(audio.currentTime, .5, 'explicit seek re-arms the ended final segment')
  await act(async () => playback.play())
  assert.equal(audio.paused, false)
  assert.equal(audio.starts, starts + 1)
  await act(async () => playback.pause())
  await act(async () => playback.scrub(0))
  audio.time = 1.98; audio.ended = true; audio.paused = true
  await act(async () => playback.play())
  now += 30202
  const pending = [...frames.values()]
  frames.clear()
  await act(async () => { for (const fn of pending) fn(now) })
  assert.equal(playback.currentMs, 30202)
  assert.equal(audio.currentTime, 0)
  assert.equal(audio.paused, false, 'entering the final segment re-arms it on a replay of the chain')
  assert.equal(audio.starts, starts + 2)
})

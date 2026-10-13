import assert from 'node:assert/strict'
import test from 'node:test'
import { nestedPlaybackAt, syncNestedAudio } from '../src/recording/nestedPlayback'
import type { RecordingEvent } from '../src/recording/recorder'

const events: RecordingEvent[] = [
  { t: 100, kind: 'sticky-playback', shapeId: 'shape:inner', timeMs: 0, playing: true, muted: false },
  { t: 800, kind: 'sticky-playback', shapeId: 'shape:other', timeMs: 900, playing: true, muted: true },
  { t: 1000, kind: 'sticky-playback', shapeId: 'shape:inner', timeMs: 900, playing: false, muted: false },
  { t: 1400, kind: 'sticky-playback', shapeId: 'shape:inner', timeMs: 200, playing: false, muted: false },
  { t: 1800, kind: 'sticky-playback', shapeId: 'shape:inner', timeMs: 200, playing: true, muted: false },
]

test('nested replay follows recorded play, pause, and seek rather than its own wall clock', () => {
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 99, true), { timeMs: Infinity, playing: false, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 900, true), { timeMs: 800, playing: true, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 1200, true), { timeMs: 900, playing: false, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 1600, true), { timeMs: 200, playing: false, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 2100, true), { timeMs: 500, playing: true, muted: false })
})

test('outer pause freezes child audio while a backward seek reconstructs child time', () => {
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 2100, false), { timeMs: 500, playing: false, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:inner', 500, false), { timeMs: 400, playing: false, muted: false })
  assert.deepEqual(nestedPlaybackAt(events, 'shape:other', 2100, true), { timeMs: 2200, playing: true, muted: true })
})

test('old recordings rest nested stickies at their final drawing without starting audio', () => {
  assert.deepEqual(nestedPlaybackAt([], 'shape:inner', 2000, true), { timeMs: Infinity, playing: false, muted: false })
})

test('nested audio starts, corrects drift, pauses and seeks with the outer clock', () => {
  let starts = 0
  const audio = { currentTime: 0, paused: true, muted: false,
    play() { starts++; this.paused = false; return Promise.resolve() },
    pause() { this.paused = true },
  }
  const sync = (timeMs: number, playing: boolean, muted = false) => syncNestedAudio(audio as unknown as HTMLAudioElement, { timeMs, playing, muted }, 3000)
  sync(500, true)
  assert.equal(audio.currentTime, .5)
  assert.equal(audio.paused, false)
  sync(520, true)
  assert.equal(starts, 1, 'a frame does not restart the track')
  assert.equal(audio.currentTime, .5, 'minor frame skew does not continuously seek')
  sync(1700, true, true)
  assert.equal(audio.currentTime, 1.7)
  assert.equal(audio.muted, true)
  sync(200, false)
  assert.equal(audio.currentTime, .2)
  assert.equal(audio.paused, true)
  sync(Infinity, true)
  assert.equal(audio.currentTime, 3)
  assert.equal(audio.paused, true, 'child stops at its own end')
})

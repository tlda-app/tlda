import assert from 'node:assert/strict'
import test from 'node:test'
import { syncSegmentAudio } from '../src/recording/segmentAudio'

// A short media track under a longer metadata/ink interval, as measured on
// preview: audio ends at 1.98 s, but its interval is 30,202–33,630 ms.
const segment = { src: '/audio/take', fromMs: 30202, toMs: 33630 }

function shortAudio() {
  return {
    time: 1.98, ended: true, paused: true, muted: false, starts: 0,
    get currentTime() { return this.time },
    set currentTime(time: number) { this.time = time; this.ended = false },
    play() {
      this.starts++
      if (this.ended) this.currentTime = 0
      this.ended = false
      this.paused = false
      return Promise.resolve()
    },
    pause() { this.paused = true },
  }
}

test('animation frames do not restart ended audio and reset the recording clock backward', () => {
  const audio = shortAudio()
  const atEnd = segment.fromMs + audio.currentTime * 1000
  for (let t = atEnd; t < segment.toMs; t += 16) {
    syncSegmentAudio(audio as unknown as HTMLAudioElement, segment, t, true)
    assert.equal(audio.starts, 0, 'an ended element must not be re-played by animation frames')
    assert.equal(audio.currentTime, 1.98, 'the spent track must not be sought on each frame')
  }
})

test('explicit replay, seek and entry into another segment re-arm ended audio', () => {
  for (const [offset, playing] of [[0, true], [500, false], [1000, true]] as const) {
    const audio = shortAudio()
    syncSegmentAudio(audio as unknown as HTMLAudioElement, segment, segment.fromMs + offset, playing, undefined, true)
    assert.equal(audio.currentTime, offset / 1000)
    assert.equal(audio.ended, false)
    assert.equal(audio.starts, playing ? 1 : 0)
    assert.equal(audio.paused, !playing)
  }
})

test('ordinary playing audio corrects drift, pauses and mutes; inactive segments stay paused', () => {
  const audio = shortAudio()
  audio.currentTime = .5
  audio.paused = false
  syncSegmentAudio(audio as unknown as HTMLAudioElement, segment, segment.fromMs + 550, true)
  assert.equal(audio.currentTime, .5, 'normal frame skew does not seek continuously')
  syncSegmentAudio(audio as unknown as HTMLAudioElement, segment, segment.fromMs + 1200, false, true)
  assert.equal(audio.currentTime, 1.2)
  assert.equal(audio.paused, true)
  assert.equal(audio.muted, true)
  syncSegmentAudio(audio as unknown as HTMLAudioElement, undefined, segment.toMs, true)
  assert.equal(audio.paused, true)
  assert.equal(audio.starts, 0)
})

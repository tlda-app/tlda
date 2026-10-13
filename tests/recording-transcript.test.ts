import assert from 'node:assert/strict'
import test from 'node:test'
import { captureRecordingTranscript, type TranscriptSource, type TranscriptWord } from '../src/recording/recordingTranscript'
import { VoiceAudioClock } from '../shared/voice-audio-clock.mjs'

const word = (id: string, startMs: number, endMs: number, text = id): TranscriptWord => ({ id, startMs, endMs, text })
function source() {
  let sink: Parameters<TranscriptSource>[0]
  let releases = 0, flushes = 0
  return {
    subscribe: ((s) => { sink = s; return { flush: () => { flushes++; return true }, release: () => { releases++ } } }) as TranscriptSource,
    result: (words: TranscriptWord[], final = true) => sink.result({ words, final }),
    error: (reason: string) => sink.error(reason),
    counts: () => ({ releases, flushes }),
  }
}

test('only recorded words survive pause/resume, including a delayed pre-pause final', async () => {
  const s = source(), c = captureRecordingTranscript(1000, s.subscribe, 0)
  c.pause(2000)
  s.result([word('before', 800, 900), word('recorded', 1100, 1500), word('crossing', 1900, 2100), word('paused', 2100, 2500)])
  c.resume(3000)
  s.result([word('resumed', 3100, 3500)])
  const saved = await c.finish(4000)
  assert.deepEqual(saved.segments, [
    { startMs: 100, endMs: 500, text: 'recorded' },
    { startMs: 1100, endMs: 1500, text: 'resumed' },
  ])
})

test('interims are not saved, duplicate finals are ignored, repeated spoken words remain', async () => {
  const s = source(), c = captureRecordingTranscript(0, s.subscribe, 0)
  const a = word('a', 100, 200, 'Yes.')
  s.result([a], false)
  assert.deepEqual(c.snapshot().segments, [])
  s.result([a]); s.result([a]); s.result([word('b', 300, 400, 'Yes.')])
  assert.equal((await c.finish(500)).segments.map(w => w.text).join(' '), 'Yes. Yes.')
})

test('Wrap drains a late final but excludes speech captured after Wrap', async () => {
  const s = source(), c = captureRecordingTranscript(100, s.subscribe, 20)
  s.result([word('tail', 150, 250)], false)
  const saved = c.finish(300)
  setTimeout(() => s.result([word('tail', 150, 250), word('later', 350, 400)]), 0)
  assert.deepEqual((await saved).segments, [{ startMs: 50, endMs: 150, text: 'tail' }])
  assert.deepEqual(s.counts(), { flushes: 1, releases: 1 })
})

test('cancel releases without finalization or collecting a later result', () => {
  const s = source(), c = captureRecordingTranscript(0, s.subscribe, 0)
  c.cancel(); s.result([word('late', 10, 20)])
  assert.deepEqual(c.snapshot().segments, [])
  assert.deepEqual(s.counts(), { flushes: 0, releases: 1 })
})

test('service failure preserves captured words and reports partial output', async () => {
  const s = source(), c = captureRecordingTranscript(0, s.subscribe, 0)
  s.result([word('kept', 10, 20)]); s.error('Service unavailable')
  const saved = await c.finish(30)
  assert.equal(saved.status, 'partial')
  assert.equal(saved.error, 'Service unavailable')
  assert.equal(saved.segments[0].text, 'kept')
})

test('unfinalized speech is reported rather than saved as authoritative text', async () => {
  const s = source(), c = captureRecordingTranscript(0, s.subscribe, 0)
  s.result([word('provisional', 10, 20)], false)
  const saved = await c.finish(30)
  assert.equal(saved.status, 'unavailable')
  assert.match(saved.error!, /did not finish/)
  assert.deepEqual(saved.segments, [])
})

test('two recordings cannot inherit each other’s delayed words', async () => {
  const a = source(), b = source()
  const first = captureRecordingTranscript(100, a.subscribe, 20)
  const done = first.finish(200)
  const second = captureRecordingTranscript(300, b.subscribe, 0)
  const result = [word('first', 120, 150), word('second', 320, 350)]
  a.result(result); b.result(result)
  assert.equal((await done).segments.map(w => w.text).join(' '), 'first')
  assert.equal((await second.finish(400)).segments.map(w => w.text).join(' '), 'second')
})

test('a throwing finalization releases its subscription and reports unavailable text', async () => {
  let released = false
  const c = captureRecordingTranscript(0, () => ({ flush() { throw Error('offline') }, release() { released = true } }), 0)
  assert.equal((await c.finish(30)).status, 'unavailable')
  assert.equal(released, true)
})

test('PCM offsets map to capture time across buffering and untimed frames', () => {
  const clock = new VoiceAudioClock('connection-1')
  clock.append(3200, undefined)
  clock.append(3200, { endMs: 1200 })
  clock.append(3200, { endMs: 1300 })
  assert.deepEqual(clock.words([
    { start: 0, end: .05, word: 'before' },
    { start: .15, end: .25, word: 'kept', punctuated_word: 'Kept.' },
  ]), [{ id: 'connection-1:0.15:0.25', text: 'Kept.', startMs: 1150, endMs: 1250 }])
  clock.prune(200)
  assert.equal(clock.spans.length, 2)
  const next = new VoiceAudioClock('connection-2')
  next.append(3200, { endMs: 2200 })
  assert.equal(next.words([{ start: 0, end: .05, word: 'new' }])[0].startMs, 2100)
})

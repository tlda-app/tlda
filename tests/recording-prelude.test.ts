import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { segmentAt, shapesAt, splicePrelude } from '../src/recording/prelude'
import type { RecordingEvent, RecordingMeta } from '../src/recording/recorder'

const stroke = (t: number, put: Array<Record<string, unknown>>, remove: string[] = []): RecordingEvent => ({ kind: 'stroke', t, put: put as never, remove: remove as never })

const recording = (id: string, duration_ms: number, events: RecordingEvent[], extra: Partial<RecordingMeta> = {}): RecordingMeta => ({
  id, duration_ms, events, room: 'r', created_at: 0, audioMime: 'audio/webm', ...extra,
} as RecordingMeta)

describe('a recording continued from a cut', () => {
  const first = recording('a', 4000, [
    stroke(500, [{ id: 's1', type: 'draw', x: 1 }]),
    stroke(1500, [{ id: 's2', type: 'draw', x: 2 }]),
    stroke(3000, [{ id: 's1', type: 'draw', x: 9 }]),
    stroke(3500, [], ['s2']),
  ], { transcript: { source: 'x', status: 'done', segments: [{ startMs: 0, endMs: 1000, text: 'one' }, { startMs: 1000, endMs: 3000, text: 'two' }, { startMs: 3200, endMs: 3900, text: 'tail' }] } as never })
  const second = recording('b', 2000, [
    stroke(0, [{ id: 's1', type: 'draw', x: 1 }, { id: 's2', type: 'draw', x: 2 }]),
    stroke(800, [{ id: 's3', type: 'draw', x: 3 }]),
  ], { prelude: { recordingId: 'a', untilMs: 2000 }, transcript: { source: 'x', status: 'done', segments: [{ startMs: 100, endMs: 900, text: 'three' }] } as never })
  const load = async (id: string) => (id === 'a' ? first : null)
  const audioSrc = (id: string) => `/audio/${id}`

  it('is the shapes at the cut', () => {
    const at = shapesAt(first.events, 2000)
    assert.deepEqual([...at.keys()], ['s1', 's2'])
    assert.equal((at.get('s1') as { x: number }).x, 1)
    assert.deepEqual([...shapesAt(first.events, 3600).keys()], ['s1'])
    assert.equal((shapesAt(first.events, 3600).get('s1') as { x: number }).x, 9)
  })

  it('plays the prelude to the cut, then the new take', async () => {
    const spliced = await splicePrelude(second, load, audioSrc)
    assert.equal(spliced.recording.duration_ms, 4000)
    assert.deepEqual(spliced.recording.events.map(e => e.t), [500, 1500, 2000, 2800])
    assert.deepEqual(spliced.audio, [
      { src: '/audio/a', fromMs: 0, toMs: 2000 },
      { src: '/audio/b', fromMs: 2000, toMs: 4000 },
    ])
    assert.deepEqual(spliced.recording.transcript?.segments.map(s => [s.startMs, s.endMs, s.text]), [[0, 1000, 'one'], [1000, 2000, 'two'], [2100, 2900, 'three']])
    assert.equal(segmentAt(spliced.audio, 1999)?.src, '/audio/a')
    assert.equal(segmentAt(spliced.audio, 2000)?.src, '/audio/b')
    assert.equal(segmentAt(spliced.audio, 4000), null)
    // The shapes after the cut are the ones the prelude left there.
    assert.deepEqual([...shapesAt(spliced.recording.events, 2000).keys()], ['s1', 's2'])
    assert.deepEqual([...shapesAt(spliced.recording.events, 3000).keys()], ['s1', 's2', 's3'])
  })

  it('plays alone when its prelude cannot be loaded', async () => {
    const spliced = await splicePrelude(second, async () => null, audioSrc)
    assert.equal(spliced.recording.duration_ms, 2000)
    assert.deepEqual(spliced.audio, [{ src: '/audio/b', fromMs: 0, toMs: 2000 }])
  })

  it('resolves a chain', async () => {
    const third = recording('c', 1000, [stroke(0, [{ id: 's4', type: 'draw' }])], { prelude: { recordingId: 'b', untilMs: 2500 } })
    const spliced = await splicePrelude(third, async id => (id === 'a' ? first : id === 'b' ? second : null), audioSrc)
    assert.equal(spliced.recording.duration_ms, 3500)
    assert.deepEqual(spliced.audio.map(s => [s.src, s.fromMs, s.toMs]), [['/audio/a', 0, 2000], ['/audio/b', 2000, 2500], ['/audio/c', 2500, 3500]])
    assert.deepEqual(spliced.recording.events.map(e => e.t), [500, 1500, 2000, 2500])
  })

  it('keeps a continued recording while adding a static final drawing without an audio URL', async () => {
    const ink = recording('ink', 0, [stroke(0, [{ id: 's1', type: 'draw', x: 4 }])], {
      audioMime: '', prelude: { recordingId: 'a', untilMs: 2000 },
    })
    const result = await splicePrelude(ink, load, audioSrc)
    assert.equal(result.recording.duration_ms, 2000)
    assert.equal(shapesAt(result.recording.events, 2000).get('s1')?.x, 4)
    assert.deepEqual(result.audio, [{ src: '/audio/a', fromMs: 0, toMs: 2000 }, { src: '', fromMs: 2000, toMs: 2000 }])
    assert.equal(segmentAt(result.audio, 1000)?.src, '/audio/a')
  })
})

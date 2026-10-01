// Units for the two chat-scroll detectors: the tab must name the bug itself
// (Skip, 10/1). Time is injected, so every window below is exact.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createReversalDetector,
  createEngageWatcher,
} from '../src/shapes/chatScrollDetectors.mjs'

const clock = () => {
  let t = 100000
  return { now: () => t, advance: (ms) => { t += ms } }
}

// --- arrival-reversal: down-then-up while following, near a commit ---

test('down then up near a commit while following emits with both legs', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now })
  d.noteCommit('arrival', 40)
  assert.equal(d.noteSample({ top: 4400, tail: 4400, following: true }), null)
  c.advance(50)
  assert.equal(d.noteSample({ top: 4440, tail: 4440, following: true }), null)
  c.advance(100)
  const evt = d.noteSample({ top: 4424, tail: 4424, following: true })
  assert.ok(evt)
  assert.equal(evt.downPx, 40)
  assert.equal(evt.firstUpPx, 16)
  assert.equal(evt.commitKind, 'arrival')
  assert.equal(evt.commitAgeMs, 150)
})

test('an up move with no prior down leg emits nothing', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now })
  d.noteCommit('arrival', 40)
  assert.equal(d.noteSample({ top: 4440, tail: 4440, following: true }), null)
  c.advance(100)
  assert.equal(d.noteSample({ top: 4424, tail: 4424, following: true }), null)
})

test('a flip while not following emits nothing', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now })
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4400, tail: 4440, following: false })
  c.advance(50)
  d.noteSample({ top: 4440, tail: 4440, following: false })
  c.advance(100)
  assert.equal(d.noteSample({ top: 4424, tail: 4424, following: false }), null)
})

test('a flip past the commit window emits nothing', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now, commitWindowMs: 1500 })
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4400, tail: 4400, following: true })
  c.advance(50)
  d.noteSample({ top: 4440, tail: 4440, following: true })
  c.advance(1600)
  assert.equal(d.noteSample({ top: 4424, tail: 4424, following: true }), null)
})

test('a flip right after his own gesture emits nothing', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now, gestureQuietMs: 500 })
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4400, tail: 4400, following: true })
  c.advance(50)
  d.noteSample({ top: 4440, tail: 4440, following: true })
  c.advance(100)
  d.noteGesture()
  c.advance(100)
  assert.equal(d.noteSample({ top: 4424, tail: 4424, following: true }), null)
})

test('a flip off a sub-threshold down leg emits nothing', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now, minDownPx: 8 })
  d.noteCommit('arrival', 4)
  d.noteSample({ top: 4400, tail: 4400, following: true })
  c.advance(50)
  d.noteSample({ top: 4404, tail: 4404, following: true })
  c.advance(100)
  assert.equal(d.noteSample({ top: 4400, tail: 4400, following: true }), null)
})

test('sub-pixel jitter neither arms nor breaks the down leg', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now })
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4400, tail: 4400, following: true })
  c.advance(20)
  assert.equal(d.noteSample({ top: 4400.3, tail: 4400, following: true }), null)
  c.advance(20)
  assert.equal(d.noteSample({ top: 4440, tail: 4440, following: true }), null)
  c.advance(20)
  assert.equal(d.noteSample({ top: 4439.8, tail: 4440, following: true }), null)
  c.advance(100)
  const evt = d.noteSample({ top: 4424, tail: 4424, following: true })
  assert.ok(evt)
  assert.ok(Math.abs(evt.downPx - 40) < 1) // jitter moves the measured start, not the leg
})

test('back-to-back flips emit once per cooldown', () => {
  const c = clock()
  const d = createReversalDetector({ now: c.now, cooldownMs: 5000 })
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4400, tail: 4400, following: true })
  c.advance(50)
  d.noteSample({ top: 4440, tail: 4440, following: true })
  c.advance(100)
  assert.ok(d.noteSample({ top: 4424, tail: 4424, following: true }))
  c.advance(200)
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4464, tail: 4464, following: true })
  c.advance(100)
  assert.equal(d.noteSample({ top: 4448, tail: 4448, following: true }), null)
  c.advance(6000)
  d.noteCommit('arrival', 40)
  d.noteSample({ top: 4488, tail: 4488, following: true })
  c.advance(100)
  assert.ok(d.noteSample({ top: 4472, tail: 4472, following: true }))
})

// --- tail-engage-failure: in-region but follow stays off ---

test('gesture samples dwelling in-region while off emit once past dwell', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now, dwellMs: 1000, minSamples: 3 })
  const sample = { inRegion: true, following: false, newBottom: 4 }
  assert.equal(w.noteGestureSample(sample), null)
  c.advance(400)
  assert.equal(w.noteGestureSample(sample), null)
  c.advance(400)
  assert.equal(w.noteGestureSample(sample), null) // 3 samples, 800ms: no dwell yet
  c.advance(400)
  const evt = w.noteGestureSample(sample)
  assert.ok(evt)
  assert.equal(evt.reason, 'in-region-without-engage')
  assert.equal(evt.samples, 4)
  assert.equal(evt.dwellMs, 1200)
})

test('re-engaging resets the gesture dwell', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now, dwellMs: 1000, minSamples: 3 })
  const off = { inRegion: true, following: false, newBottom: 4 }
  w.noteGestureSample(off)
  c.advance(400)
  w.noteGestureSample(off)
  c.advance(400)
  assert.equal(w.noteGestureSample({ inRegion: true, following: true, newBottom: 0 }), null)
  c.advance(400)
  assert.equal(w.noteGestureSample(off), null)
  c.advance(400)
  assert.equal(w.noteGestureSample(off), null)
  c.advance(400)
  assert.equal(w.noteGestureSample(off), null) // only 1200ms but samples reset: 3rd lands at 800ms
})

test('leaving the region resets the gesture dwell', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now, dwellMs: 1000, minSamples: 3 })
  const off = { inRegion: true, following: false, newBottom: 4 }
  w.noteGestureSample(off)
  c.advance(600)
  w.noteGestureSample(off)
  c.advance(600)
  assert.equal(w.noteGestureSample({ inRegion: false, following: false, newBottom: 60 }), null)
  c.advance(100)
  assert.equal(w.noteGestureSample(off), null)
  c.advance(600)
  assert.equal(w.noteGestureSample(off), null)
})

test('an arrival finding the reader stranded in-region emits arrivals-piling', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now })
  const evt = w.noteArrivalWhileOff({ bottomDistance: 6, eps: 9, pendingDeparture: false, commitKind: 'arrival' })
  assert.ok(evt)
  assert.equal(evt.reason, 'arrivals-piling')
  assert.equal(evt.bottomDistancePx, 6)
})

test('arrivals-piling stays quiet while a departure is pending or outside the region', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now })
  assert.equal(
    w.noteArrivalWhileOff({ bottomDistance: 6, eps: 9, pendingDeparture: true, commitKind: 'arrival' }),
    null,
  )
  assert.equal(
    w.noteArrivalWhileOff({ bottomDistance: 60, eps: 9, pendingDeparture: false, commitKind: 'arrival' }),
    null,
  )
})

test('the two triggers share one cooldown', () => {
  const c = clock()
  const w = createEngageWatcher({ now: c.now, dwellMs: 1000, minSamples: 3, cooldownMs: 10000 })
  assert.ok(w.noteArrivalWhileOff({ bottomDistance: 6, eps: 9, pendingDeparture: false, commitKind: 'arrival' }))
  const off = { inRegion: true, following: false, newBottom: 4 }
  w.noteGestureSample(off)
  c.advance(600)
  w.noteGestureSample(off)
  c.advance(600)
  assert.equal(w.noteGestureSample(off), null)
})

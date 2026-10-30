import test from 'node:test'
import assert from 'node:assert/strict'
import { recordedSvgPages } from './recorded-svg-page.mjs'

// Mechanism checks only. Native recording and retained rendering acceptance
// must additionally use actual producer output through the application.
const shape = { id: 'shape:document-page-0', type: 'svg-page', props: { pageIndex: 0 } }
const sentinel = version => ({ id: 'shape:doc-version--sentinel', type: 'doc-version',
  props: { commitHash: version, sourceRevision: version.repeat(40).slice(0, 40) } })
const snapshot = version => ({ document: { store: { [shape.id]: shape,
  'shape:doc-version--sentinel': sentinel(version) } } })
const stroke = (t, version) => ({ t, kind: 'stroke', put: [sentinel(version)], remove: [] })
const versions = (recording, interval) => recordedSvgPages(recording, shape.id, interval).map(page => page.version)

test('published identities exclude the raw base and complete all start-time changes', () => {
  const recording = { duration_ms: 30000, baseSnapshot: snapshot('aaaaaaa'),
    events: [{ t: 5000, kind: 'base', snapshot: snapshot('bbbbbbb') }, stroke(10000, 'ccccccc'),
      stroke(15000, 'ddddddd'), stroke(15000, 'eeeeeee'), stroke(18000, 'fffffff'), stroke(22000, '1111111')] }
  assert.deepEqual(versions(recording), ['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd', 'eeeeeee', 'fffffff', '1111111'])
  assert.deepEqual(versions(recording, { startMs: 15000, endMs: 20000 }), ['eeeeeee', 'fffffff'])
  assert.deepEqual(versions(recording, { startMs: 16000, endMs: 20000 }), ['eeeeeee', 'fffffff'])
})

test('published identities inspect only the completed state at each in-interval timestamp', () => {
  const recording = { duration_ms: 30000, baseSnapshot: snapshot('aaaaaaa'), events: [
    stroke(16000, 'bbbbbbb'), { t: 16000, kind: 'base', snapshot: snapshot('ccccccc') },
    stroke(16000, 'ddddddd'), { t: 20000, kind: 'stroke', put: [sentinel('eeeeeee')], remove: [shape.id] },
  ] }
  assert.deepEqual(versions(recording, { startMs: 15000, endMs: 20000 }), ['aaaaaaa', 'ddddddd'])
})

test('the start state includes removal and zero-time base changes; invalid intervals refuse', () => {
  const recording = { duration_ms: 30000, baseSnapshot: snapshot('aaaaaaa'), events: [
    { t: 0, kind: 'base', snapshot: snapshot('bbbbbbb') },
    { t: 10000, kind: 'stroke', put: [], remove: [shape.id] },
  ] }
  assert.deepEqual(versions(recording, { startMs: 0, endMs: 5000 }), ['bbbbbbb'])
  assert.deepEqual(versions(recording, { startMs: 15000, endMs: 20000 }), [])
  assert.throws(() => versions(recording, { startMs: 15000, endMs: 40000 }), /Invalid published recording interval/)
})

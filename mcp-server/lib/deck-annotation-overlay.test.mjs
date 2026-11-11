import test from 'node:test'
import assert from 'node:assert/strict'
import { b64Vecs } from '@tldraw/tlschema'
import { annotationShapeTypes, deckAnnotationOverlays, findDeckStripPage } from './deck-annotation-overlay.mjs'
import { identitySatisfies } from './deck-capture.mjs'

const W = 1290
const STRIDE = W * 1.5
const page = {
  typeName: 'shape', type: 'html-page', id: 'shape:deck', parentId: 'page:page', x: 0, y: 0,
  props: { w: 3 * STRIDE + W, h: 1151, url: 'https://example.test/docs/p/decks/d.html?_tldaDeck=1&view=scroll' },
}
const writing = { ...page, id: 'shape:writing', props: { ...page.props, url: `${page.props.url}&_tldaWriting=1` } }
const pen = (id, x, y, deckSlide) => ({
  typeName: 'shape', type: 'draw', id, parentId: 'page:page', x, y, opacity: 1,
  meta: deckSlide ? { deckSlide } : {},
  props: { color: 'red', size: 's', scale: 1, segments: [{ type: 'free', path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: 10, y: 5, z: 0.5 }]) }] },
})
const slides = [0, 1, 2, 3].map(index => ({ index, id: `s${index}` }))

test('the strip is the deck page that is not the writing view', () => {
  assert.equal(findDeckStripPage([writing, page], 'decks/d.html'), page)
})

test('a mark lands on its slide at its offset from the slide origin', () => {
  const m = deckAnnotationOverlays([page, pen('shape:a', 2 * STRIDE + 100, 40, { n: 3, id: 's2' })], { page, width: W, types: annotationShapeTypes(true), slides })
  assert.deepEqual([...m.keys()], [2])
  assert.match(m.get(2).svg, /translate\(100 40\)/)
  assert.deepEqual(m.get(2).kinds, { pen: 1 })
})

test('a mark follows its slide id into a build where that slide moved', () => {
  const moved = [{ index: 0, id: 's0' }, { index: 1, id: 'new' }, { index: 2, id: 's1' }, { index: 3, id: 's2' }]
  const m = deckAnnotationOverlays([page, pen('shape:a', STRIDE + 7, 9, { n: 2, id: 's1' })], { page, width: W, types: annotationShapeTypes(true), slides: moved })
  assert.deepEqual([...m.keys()], [2])
  assert.match(m.get(2).svg, /translate\(7 9\)/)
})

test('an unstamped mark is placed by where it sits on the strip', () => {
  const m = deckAnnotationOverlays([page, pen('shape:a', STRIDE + 50, 0, null)], { page, width: W, types: annotationShapeTypes(true), slides })
  assert.deepEqual([...m.keys()], [1])
})

test('only the requested kinds are drawn, and an unknown kind is refused by name', () => {
  const m = deckAnnotationOverlays([page, pen('shape:a', 5, 5, { n: 1, id: 's0' })], { page, width: W, types: annotationShapeTypes(['highlight']), slides })
  assert.equal(m.size, 0)
  assert.throws(() => annotationShapeTypes(['pens']), /unknown annotation kind "pens"/)
})

test('a capture with marks drawn is not reused for one without, or the reverse', () => {
  const base = { project: 'p', deckFile: 'd', sourceFile: 's', deckBytes: 'b', bridgeSha: 'br', walkVersion: 13, runnerSha: 'r', sourceRevision: 'x', buildId: 'y', capture: { viewportW: 700, viewportH: 6200, dsf: 1 } }
  assert.equal(identitySatisfies(base, { ...base }), true)
  assert.equal(identitySatisfies({ ...base, overlaySha: 'o' }, base), false)
  assert.equal(identitySatisfies(base, { ...base, overlaySha: 'o' }), false)
  assert.equal(identitySatisfies({ ...base, overlaySha: 'o' }, { ...base, overlaySha: 'o' }), true)
})

test('a mark is described by what its stroke does', async () => {
  const { markGesture } = await import('./deck-annotation-overlay.mjs')
  const stroke = points => ({ type: 'draw', props: { segments: [{ type: 'free', path: b64Vecs.encodePoints(points.map(([x, y]) => ({ x, y, z: 0.5 }))) }] } })
  const ring = Array.from({ length: 40 }, (_, i) => [100 + 80 * Math.cos(i / 6.2), 100 + 40 * Math.sin(i / 6.2)])
  assert.equal(markGesture(stroke(ring)), 'encircles')
  assert.equal(markGesture(stroke([[0, 0], [100, 3], [200, 1]])), 'horizontal line')
  assert.equal(markGesture(stroke([[0, 0], [60, 60]])), 'diagonal line')
  assert.equal(markGesture(stroke([[0, 0], [3, 2]])), 'dot')
})

test('each captured frame lists its marks: what, on which words or figure, where', async () => {
  const { marksText } = await import('./deck-capture.mjs')
  const text = marksText([
    { kind: 'pen', color: 'light-green', gesture: 'underlines', words: 'average effect', box: { x: 10, y: 20, w: 100, h: 8 } },
    { kind: 'pen', color: 'red', gesture: 'encircles', words: '', figures: ['figure 2 of 3'], box: { x: 1, y: 2, w: 3, h: 4 } },
    { kind: 'highlight', color: 'violet', gesture: 'highlights', empty: true, words: '' },
  ])
  assert.match(text, /light-green pen underlines "average effect" at 10,20 \(100×8 px\)/)
  assert.match(text, /red pen encircles on figure 2 of 3 at 1,2/)
  assert.match(text, /violet highlight: a tap with no stroke length/)
  assert.equal(marksText(undefined), '')
})

test('a capture drawn in a person\'s browser is never reused as a runner capture', async () => {
  const { findReusableCapture } = await import('./deck-capture.mjs')
  const base = { project: 'p', deckFile: 'd', sourceFile: 's', deckBytes: 'b', bridgeSha: 'br', walkVersion: 13, runnerSha: 'r', sourceRevision: 'x', buildId: 'y', capture: { viewportW: 1400, viewportH: 6200, dsf: 1 } }
  const legacyViewer = { identity: base, manifest: { assetBytes: { scope: 'viewer-window-clone' }, states: [] } }
  assert.equal(findReusableCapture({ captures: { a: legacyViewer } }, base), null)
  assert.equal(identitySatisfies({ ...base, renderer: 'viewer' }, base), false)
  const runner = { identity: base, manifest: { assetBytes: { scope: 'page' }, states: [] } }
  assert.equal(findReusableCapture({ captures: { a: legacyViewer, b: runner } }, base), runner)
})

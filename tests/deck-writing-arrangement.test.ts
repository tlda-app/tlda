import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor } from 'tldraw'
import type { SvgDocument } from '../src/loaders/types'
import { deckArrangementOptions, deckLayout } from '../src/loaders/deckLayout'
import { deckArrangementLevel, deckArrangementPresented, deckWritingShapeId, deckWritingUrl, pageNearItsViewport, pageOrArrangementNearViewport, reconcileDeckWritingShape } from '../src/loaders/deckWriting'
import { keepDeckPresentation, releaseDeckPresentation } from '../src/deckNavHandshake'
import { documentFlowAxis } from '../src/shapes/document-flow-axis'
import { isDocumentPageShape, spatialDeckStripInView } from '../src/shapes/document-pages'
import { createSlidesShapes } from '../src/loaders/createShapes'

const slides = [
  { index: 0, indexh: 0, indexv: 0, id: 'first' },
  { index: 1, indexh: 0, indexv: 1, id: 'tall', measuredHeight: 2300 },
  { index: 2, indexh: 1, indexv: 0, id: 'last' },
]
const previewUrl = '/docs/deck/main.html?_tldaDeck=1&view=scroll'

test('writing geometry leaves one authored-height gap after fitting and overflowing slides', () => {
  const before = structuredClone(slides)
  const options = { width: 1290, height: 1000 }
  const preview = deckLayout(slides, { ...options, ...deckArrangementOptions(previewUrl) })
  const writing = deckLayout(slides, { ...options, ...deckArrangementOptions(deckWritingUrl(previewUrl)) })
  assert.deepEqual(preview.rects.map(r => [r.x, r.y]), [[0, 0], [1935, 0], [3870, 0]])
  assert.deepEqual(writing.rects.map(r => [r.x, r.y, r.height]), [[0, 0, 1000], [0, 2000, 2300], [0, 5300, 1000]])
  assert.deepEqual(writing.rects.map(r => [r.index, r.indexh, r.indexv]), preview.rects.map(r => [r.index, r.indexh, r.indexv]))
  assert.deepEqual(slides, before)
})

function setup() {
  const primary = {
    id: 'shape:deck-deck', type: 'html-page', parentId: 'page:page', x: 0, y: 0,
    isLocked: true, props: { w: 5160, h: 2300, url: previewUrl, source: 'main.qmd' }, meta: {},
  }
  const records = new Map<string, typeof primary>([[primary.id, primary]])
  let readonly = false
  let viewport = { minX: 0, maxX: 1400, minY: 0, maxY: 1000 }
  const editor = {
    getShape: (id: string) => records.get(id),
    getCurrentPageShapes: () => [...records.values()],
    getShapePageBounds: (id: string) => {
      const s = records.get(id)
      return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h } : null
    },
    getViewportPageBounds: () => viewport,
    getIsReadonly: () => readonly,
    run: (fn: () => void) => fn(),
    sendToBack: () => {},
    createShapes: (shapes: typeof primary[]) => shapes.forEach(s => records.set(s.id, s)),
    store: {
      put: (shapes: typeof primary[]) => shapes.forEach(s => records.set(s.id, s)),
      remove: (ids: string[]) => ids.forEach(id => records.delete(id)),
    },
  } as unknown as Editor
  const document = {
    name: 'deck', format: 'slides', pages: [{ shapeId: primary.id, src: previewUrl, source: { file: 'main.qmd' }, bounds: { x: 0, y: 0, w: 5160, h: 2300 } }],
    slideInfo: [{ file: 'main.html', width: 1290, height: 1000, slides }],
  } as unknown as SvgDocument
  return { editor, document, primary, records, setReadonly: () => { readonly = true }, look: (v: typeof viewport) => { viewport = v } }
}

test('opt-in creates one persistent view of the canonical file without another manifest entry', () => {
  const { editor, document, primary, records } = setup()
  const before = structuredClone(document)
  assert.equal(reconcileDeckWritingShape(editor, document), null)
  assert.equal(records.size, 1)
  const writing = reconcileDeckWritingShape(editor, document, true)!
  assert.equal(writing.id, deckWritingShapeId(primary.id))
  assert.equal(writing.props.source, primary.props.source)
  assert.equal(new URL(writing.props.url, 'http://local').pathname, '/docs/deck/main.html')
  assert.equal(writing.isLocked, true)
  assert.equal(isDocumentPageShape(writing), false)
  assert.equal(isDocumentPageShape(primary), true)
  assert.equal(reconcileDeckWritingShape(editor, document, true), writing)
  assert.equal(records.size, 2)
  assert.equal(records.get(primary.id), primary)
  assert.deepEqual(document, before)
  writing.props.url += '&_tldaReload=123'
  assert.equal(reconcileDeckWritingShape(editor, document)?.props.url, writing.props.url)
})

test('read-only opening does not create a writing shape', () => {
  const { editor, document, records, setReadonly } = setup()
  setReadonly()
  assert.equal(reconcileDeckWritingShape(editor, document, true), null)
  assert.equal(records.size, 1)
})

test('normal slide reconciliation retains the writing view and its measured geometry', () => {
  const { editor, document, records } = setup()
  const writing = reconcileDeckWritingShape(editor, document, true)!
  writing.props.h = 6300
  writing.props.url += '&_tldaReload=42'
  createSlidesShapes(editor, document)
  assert.equal(records.get(writing.id), writing)
  assert.equal(writing.props.h, 6300)
  assert.equal(document.pages.length, 1)
  document.pages[0].source = { file: 'renamed.qmd' } as typeof document.pages[0]['source']
  document.pages[0].src = '/docs/deck/renamed.html?_tldaDeck=1&view=scroll'
  createSlidesShapes(editor, document)
  assert.equal(records.size, 2)
  assert.equal(records.get(writing.id)?.props.source, 'renamed.qmd')
  assert.match(records.get(writing.id)!.props.url, /renamed.html.*_tldaWriting=1/)
})

test('HUD flow follows the writing view into its side margin and returns to preview flow', () => {
  const { editor, document, primary, look } = setup()
  const writing = reconcileDeckWritingShape(editor, document, true)!
  look({ minX: writing.x - 400, maxX: writing.x + 1400, minY: 2000, maxY: 3000 })
  assert.equal(spatialDeckStripInView(editor)?.shape.id, writing.id)
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [primary] })), 'y')
  look({ minX: writing.x - 1600, maxX: writing.x - 200, minY: 3000, maxY: 4000 })
  assert.equal(spatialDeckStripInView(editor)?.shape.id, writing.id)
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [primary] })), 'y')
  look({ minX: 0, maxX: 1400, minY: 0, maxY: 1000 })
  assert.equal(spatialDeckStripInView(editor)?.shape.id, primary.id)
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [primary] })), 'x')
})

test('each arrangement keeps the other one mounted while either is in view', () => {
  const { editor, document, primary, look } = setup()
  // Far down the writing strip: the preview deck alone is outside its own margin.
  look({ minX: -3870, maxX: -2470, minY: 12000, maxY: 13000 })
  assert.equal(pageOrArrangementNearViewport(editor, primary as never, 3), false, 'no writing view yet: unchanged gate')
  const writing = reconcileDeckWritingShape(editor, document, true)!
  writing.props.h = 14000
  assert.equal(pageOrArrangementNearViewport(editor, primary as never, 3), true, 'preview frame stays live under Writing')
  look({ minX: 4000, maxX: 5400, minY: 0, maxY: 1000 })
  assert.equal(pageOrArrangementNearViewport(editor, writing as never, 3), true, 'writing frame stays live under Preview')
  look({ minX: 90000, maxX: 91400, minY: 90000, maxY: 91000 })
  assert.equal(pageOrArrangementNearViewport(editor, primary as never, 3), false)
  assert.equal(pageOrArrangementNearViewport(editor, writing as never, 3), false)
})

// A slide preview opened from the Writing layout is a clip viewport looking at
// the canvas deck while the main view looks at the Writing copy. Measured from
// the main viewport, the Writing copy loaded a second full deck, unseen, into
// every preview.
test('a clip viewport keeps live only the arrangement it shows', () => {
  const { editor, document, primary, look } = setup()
  const writing = reconcileDeckWritingShape(editor, document, true)!
  writing.props.h = 14000
  // The main view is far down the Writing strip; the preview shows a slide of the canvas deck.
  look({ minX: -3870, maxX: -2470, minY: 12000, maxY: 13000 })
  const preview = { x: 4000, y: 0, w: 1290, h: 1000 }
  assert.equal(pageNearItsViewport(editor, primary as never, 3, preview), true, 'the preview draws the canvas deck')
  assert.equal(pageNearItsViewport(editor, writing as never, 3, preview), false, 'and not the Writing copy the main view is on')
  assert.equal(pageNearItsViewport(editor, writing as never, 3, null), false, 'an unregistered clip loads nothing yet')
  // The main canvas keeps its rule: both arrangements stay live together.
  assert.equal(pageNearItsViewport(editor, primary as never, 3), true)
  assert.equal(pageNearItsViewport(editor, writing as never, 3), true)
})

test('the presented deck keeps both arrangements at full detail, and only that deck', () => {
  const { editor, document, primary, records } = setup()
  const writing = reconcileDeckWritingShape(editor, document, true)!
  const other = { ...primary, id: 'shape:other-deck' }
  records.set(other.id, other)
  assert.equal(deckArrangementPresented(editor, primary as never), false)
  keepDeckPresentation(editor, writing.id, primary.id)
  assert.equal(deckArrangementPresented(editor, writing as never), true, 'presented Writing view')
  assert.equal(deckArrangementPresented(editor, primary as never), true, 'its Preview partner keeps its frame at map zoom')
  assert.equal(deckArrangementPresented(editor, other as never), false, 'an unrelated deck still unloads')
  keepDeckPresentation(editor, primary.id, primary.id)
  assert.equal(deckArrangementPresented(editor, writing as never), true, 'Preview presented: Writing partner kept')
  releaseDeckPresentation(editor)
  assert.equal(deckArrangementPresented(editor, primary as never), false)
  assert.equal(deckArrangementPresented(editor, writing as never), false)
})

// Slides do not clip, ever. A sketch measures no slide height, so an
// unmeasured tall slide is cropped by its frame -- so BOTH arrangements of the
// presented deck stay at full detail, at every zoom. Narrowing this to the
// presented shape alone clipped Skip's decks on 2026-11-03; that is what this
// test exists to catch.
test('both arrangements of the presented deck stay at full detail, so no slide can clip', () => {
  const { editor, document, primary, records } = setup()
  const writing = reconcileDeckWritingShape(editor, document, true)!
  const other = { ...primary, id: 'shape:other-deck' }
  records.set(other.id, other)
  keepDeckPresentation(editor, primary.id, primary.id)
  assert.equal(deckArrangementLevel(editor, primary as never, 'mid'), 'full', 'presented deck: full detail')
  assert.equal(deckArrangementLevel(editor, writing as never, 'mid'), 'full', 'partner: full detail, or its slides clip')
  assert.equal(deckArrangementLevel(editor, writing as never, 'full'), 'full')
  assert.equal(deckArrangementLevel(editor, writing as never, 'map'), 'full', 'partner stays full at map zoom: a tall slide must still fit')
  assert.equal(deckArrangementLevel(editor, primary as never, 'map'), 'full')
  assert.equal(deckArrangementLevel(editor, other as never, 'map'), 'map', 'unrelated deck still unloads')
  releaseDeckPresentation(editor)
  assert.equal(deckArrangementLevel(editor, primary as never, 'map'), 'map')
  assert.equal(deckArrangementLevel(editor, writing as never, 'map'), 'map')
})

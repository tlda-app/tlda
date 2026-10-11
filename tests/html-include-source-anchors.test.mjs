import test from 'node:test'
import assert from 'node:assert/strict'
import {
  htmlShapeShowingFile,
  htmlSourceLineAnchorAtCanvasY,
  htmlSourceLineCanvasPosition,
  htmlViewportSourceAnchorAtCanvasY,
} from '../src/htmlSourceAnchors.ts'
import { htmlIframeElements } from '../src/htmlIframeRegistry.ts'

// A page built from `{{< include >}}` files: blocks from the root carry
// `data-source-line`, blocks from an included file carry
// `data-source-inc="file:line"`. The viewport follow reads both and so can name
// a line of the included file; the annotation path reads only the root stamps,
// exactly as before, so a stored anchor can never name an included file.

function element({ top, line = null, inc = null }) {
  return {
    id: '',
    offsetTop: top,
    getClientRects: () => [{}],
    getAttribute: (name) => (name === 'data-source-line' ? (line == null ? null : String(line)) : name === 'data-source-inc' ? inc : null),
  }
}

function page(elements) {
  const doc = {
    querySelectorAll: (selector) => elements.filter((el) => (
      (selector.includes('data-source-inc') && el.getAttribute('data-source-inc') != null)
      || (selector.includes('data-source-line') && el.getAttribute('data-source-line') != null)
    )),
    querySelector: (selector) => {
      const m = /\[data-source-line="(\d+)"\]/.exec(selector)
      return m ? elements.find((el) => el.getAttribute('data-source-line') === m[1]) ?? null : null
    },
    getElementById: () => null,
  }
  const iframe = { contentDocument: doc, clientHeight: 1000, src: '', contentWindow: { scrollY: 0, location: { href: '' } } }
  const shape = { id: 'shape:page', type: 'html-page', props: { h: 1000, source: 'chapters/root.qmd', url: '' } }
  htmlIframeElements.clear()
  htmlIframeElements.set(shape.id, iframe)
  return { shape, doc, bounds: { x: 0, y: 0, w: 800, h: 1000 } }
}

const ELEMENTS = [
  element({ top: 100, line: 12 }),
  element({ top: 400, inc: 'chapters/part2.qmd:34' }),
  element({ top: 700, inc: 'chapters/part2.qmd:60' }),
  element({ top: 900, line: 91 }),
]

test('the viewport follow names a line of the included file while the page is in its content', () => {
  const { shape, bounds } = page(ELEMENTS)
  const inInclude = htmlViewportSourceAnchorAtCanvasY(shape, bounds, 450)
  assert.deepEqual({ file: inInclude.file, line: inInclude.line, anchored: inInclude.anchored }, { file: 'chapters/part2.qmd', line: 34, anchored: true })
  const later = htmlViewportSourceAnchorAtCanvasY(shape, bounds, 800)
  assert.deepEqual({ file: later.file, line: later.line }, { file: 'chapters/part2.qmd', line: 60 })
  const backInRoot = htmlViewportSourceAnchorAtCanvasY(shape, bounds, 950)
  assert.deepEqual({ file: backInRoot.file, line: backInRoot.line }, { file: 'chapters/root.qmd', line: 91 })
})

test('before the first stamp the follow starts at the first one, as the root-only reader does', () => {
  const { shape, bounds } = page(ELEMENTS)
  const top = htmlViewportSourceAnchorAtCanvasY(shape, bounds, 10)
  assert.deepEqual({ file: top.file, line: top.line }, { file: 'chapters/root.qmd', line: 12 })
})

test('the annotation reader ignores include stamps, so an anchor never names an included file', () => {
  const { shape, bounds } = page(ELEMENTS)
  const anchor = htmlSourceLineAnchorAtCanvasY(shape, bounds, 450)
  // Exactly what it returned before include stamps existed: the nearest ROOT block above.
  assert.deepEqual({ file: anchor.file, line: anchor.line }, { file: 'chapters/root.qmd', line: 12 })
})

test('an include line resolves only when its file is named, and root lines resolve as before', () => {
  const { shape, bounds } = page(ELEMENTS)
  const included = htmlSourceLineCanvasPosition(shape, bounds, 34, 'chapters/part2.qmd')
  assert.equal(included.anchored, true)
  assert.equal(included.file, 'chapters/part2.qmd')
  assert.equal(included.canvasY, 400)
  const root = htmlSourceLineCanvasPosition(shape, bounds, 12)
  assert.equal(root.file, 'chapters/root.qmd')
  assert.equal(root.canvasY, 100)
  // Line 34 of the ROOT does not exist, and an include line is not mistaken for it.
  const noFile = htmlSourceLineCanvasPosition(shape, bounds, 34)
  assert.equal(noFile.anchored, false)
  assert.equal(noFile.reason, 'missing-line-anchor')
})

test('the root file passed as its own file is the root, not an include', () => {
  const { shape, bounds } = page(ELEMENTS)
  const r = htmlSourceLineCanvasPosition(shape, bounds, 91, 'chapters/root.qmd')
  assert.equal(r.anchored, true)
  assert.equal(r.canvasY, 900)
})

test('the page that shows a file: its own root first, then a page carrying include stamps from it', () => {
  const { shape } = page(ELEMENTS)
  const other = { id: 'shape:other', type: 'html-page', props: { source: 'chapters/other.qmd' } }
  assert.equal(htmlShapeShowingFile([other, shape], 'chapters/root.qmd').id, 'shape:page')
  assert.equal(htmlShapeShowingFile([other, shape], 'chapters/part2.qmd').id, 'shape:page')
  assert.equal(htmlShapeShowingFile([other, shape], 'chapters/unknown.qmd'), null)
  assert.equal(htmlShapeShowingFile([other, shape], ''), null)
})

// CONTROL: annotations that exist today. An annotation stores a root-file anchor
// ({file, line, shapeId}); every client re-resolves it after each reload. Adding
// include stamps to the page must change nothing for them, in either direction:
// a stored root anchor resolves to the same position with and without include
// stamps present, and creating an annotation over included content still
// returns a root-file anchor (the nearest root block above), never a file the
// stamp attribute alone could not have taught an older client to read.

// The annotation module reaches the client config at import time, which a served
// page always has; the same stand-in the other client tests use.
const priorWindow = globalThis.window
globalThis.window = {
  location: { origin: 'https://app.test', search: '' },
  localStorage: { getItem: () => null },
  __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://app.test', ws: 'wss://app.test' },
    store: { http: 'https://app.test', ws: 'wss://app.test' }, licenseKey: '', pages: 'store',
  },
}
const { annotationSourceAnchorAtCanvasPoint, resolveAnnotationSourceAnchor } = await import('../src/annotationSourceAnchor.ts')
test.after(() => { globalThis.window = priorWindow })

function fakeEditor(shape, bounds) {
  return {
    getCurrentPageShapes: () => [shape],
    getShapePageBounds: () => bounds,
  }
}

const ROOT_ONLY = [
  element({ top: 100, line: 12 }),
  element({ top: 900, line: 91 }),
]

test('control: a stored root annotation resolves to the same place with and without include stamps', async () => {
  const stored = { anchored: true, file: 'chapters/root.qmd', line: 91, page: 0, shapeId: 'shape:page' }
  const without = page(ROOT_ONLY)
  const before = await resolveAnnotationSourceAnchor(fakeEditor(without.shape, without.bounds), { name: 'p', pages: [] }, stored)
  const withIncludes = page(ELEMENTS)
  const after = await resolveAnnotationSourceAnchor(fakeEditor(withIncludes.shape, withIncludes.bounds), { name: 'p', pages: [] }, stored)
  assert.deepEqual(after, before)
  assert.deepEqual(after, { anchored: true, canvasY: 900 })
})

test('control: a stored root anchor whose line an include also has is not captured by the include', async () => {
  // The include's own line 12 must not answer for the root's line 12.
  const collide = [
    element({ top: 100, line: 12 }),
    element({ top: 400, inc: 'chapters/part2.qmd:12' }),
  ]
  const { shape, bounds } = page(collide)
  const stored = { anchored: true, file: 'chapters/root.qmd', line: 12, page: 0, shapeId: 'shape:page' }
  const resolved = await resolveAnnotationSourceAnchor(fakeEditor(shape, bounds), { name: 'p', pages: [] }, stored)
  assert.deepEqual(resolved, { anchored: true, canvasY: 100 })
})

test('control: creating an annotation over included content still anchors to the root, as before', async () => {
  const { shape, bounds } = page(ELEMENTS)
  // A canvas point inside included content (y 450, between the include blocks).
  const created = await annotationSourceAnchorAtCanvasPoint(fakeEditor(shape, bounds), { name: 'p', format: 'qmd', pages: [] }, 10, 450)
  assert.equal(created.anchored, true)
  assert.equal(created.file, 'chapters/root.qmd')
  assert.equal(created.line, 12)
})

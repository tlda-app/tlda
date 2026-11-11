import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { htmlIframeElements } from '../src/htmlIframeRegistry'
import { htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition } from '../src/htmlSourceAnchors'
import { htmlShapeForSourceFile, shouldReuseTrackedSourceAnchor } from '../src/sourceCursorTracking'

// The frame is measured where it is laid out: an identity camera, with each
// fake frame placed exactly over its shape.
;(globalThis as unknown as { window?: object }).window ??= {}
;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (point: { x: number; y: number }) => point }

test('deck anchors use the selected horizontal slide, source spans, and visible fragments', () => {
  const dom = new JSDOM(`<div class="scroll-page"><section id="first" data-index-h="0">
    <h2 data-source-line="10">First</h2></section></div>
    <div class="scroll-page"><section id="second" data-index-h="1" data-index-v="2">
    <h2 data-source-line="100">Second</h2>
    <p class="fragment" data-fragment-index="0" data-source-line="110" data-source-end-line="115">Passage</p>
    </section></div>`)
  const doc = dom.window.document
  for (const [i, slide] of [...doc.querySelectorAll('.scroll-page')].entries()) {
    ;(slide as HTMLElement).style.setProperty('--tlda-section-top', '0px')
    Object.defineProperty(slide, 'getBoundingClientRect', { value: () => ({ left: i * 1500, right: i * 1500 + 1000, width: 1000, top: 0 }) })
    for (const el of slide.querySelectorAll<HTMLElement>('[data-source-line]')) {
      Object.defineProperty(el, 'getBoundingClientRect', { value: () => ({ left: i * 1500 + 50, top: el.tagName === 'P' ? 400 : 100 }) })
      Object.defineProperty(el, 'getClientRects', { value: () => [{}] })
      Object.defineProperty(el, 'offsetTop', { value: 0 })
    }
  }
  const shape = { id: 'shape:deck-geometry-test', props: { source: 'slides.qmd', url: '/slides.html?_tldaDeck=1' } }
  const bounds = { x: 20, y: 30, w: 2500, h: 1000 }
  htmlIframeElements.set(shape.id, {
    contentDocument: doc, clientWidth: 2500, clientHeight: 1000, getBoundingClientRect: () => ({ left: bounds.x, top: bounds.y, right: bounds.x + bounds.w, bottom: bounds.y + bounds.h, width: bounds.w, height: bounds.h }),
    contentWindow: { location: { href: shape.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  try {
    const first = htmlSourceLineAnchorAtCanvasPoint(shape, bounds, { x: 520, y: 600 })
    const second = htmlSourceLineAnchorAtCanvasPoint(shape, bounds, { x: 2020, y: 600 })
    assert.equal(first?.anchored && first.line, 10)
    assert.equal(second?.anchored && second.line, 100, 'hidden fragment does not steal the reading anchor')
    const source = htmlSourceLineCanvasPosition(shape, bounds, 113)
    assert.ok(source?.anchored)
    assert.equal(source.canvasX, 2020, 'source moves to the horizontal slide center')
    assert.equal(source.canvasY, 430, 'nested offsetTop is not the document position')
    assert.deepEqual(source.slide, { indexh: 1, indexv: 2, canvasTop: 30, fragmentCount: 1 })
    doc.querySelector('.fragment')!.classList.add('visible')
    const shown = htmlSourceLineAnchorAtCanvasPoint(shape, bounds, { x: 2020, y: 600 })
    assert.equal(shown?.anchored && shown.line, 110, 'revealed fragment becomes a reading anchor')
    doc.querySelector('.fragment')!.classList.add('current-fragment')
    const stepped = htmlSourceLineAnchorAtCanvasPoint(shape, bounds, { x: 2020, y: 200 })
    assert.equal(stepped?.anchored && stepped.line, 110, 'fragment stepping follows the revealed passage without a camera move')
  } finally {
    htmlIframeElements.delete(shape.id)
    dom.window.close()
  }
})

test('writing source spans use the originating view and accumulated overflowing slide positions', () => {
  const dom = new JSDOM('<div class="scroll-page"><section data-index-h="0"><p data-source-line="10">First</p></section></div><div class="scroll-page"><section data-index-h="1"><p data-source-line="110">Overflow</p></section></div><div class="scroll-page"><section data-index-h="2"><p class="fragment visible current-fragment" data-fragment-index="1" data-source-line="310" data-source-end-line="315">Last</p></section></div>')
  const shape = { id: 'shape:writing', type: 'html-page', props: { source: 'slides.qmd', url: '/slides.html?_tldaDeck=1&_tldaWriting=1' } }
  const preview = { ...shape, id: 'shape:preview', props: { ...shape.props, url: '/slides.html?_tldaDeck=1' } }
  const bounds = { x: -4000, y: 50, w: 1000, h: 6300 }
  for (const [i, slide] of [...dom.window.document.querySelectorAll('.scroll-page')].entries()) {
    ;(slide as HTMLElement).style.setProperty('--tlda-section-top', '0px')
    const top = [0, 2000, 5300][i], height = [1000, 2300, 1000][i]
    Object.defineProperty(slide, 'getBoundingClientRect', { value: () => ({ left: 0, right: 1000, width: 1000, top, bottom: top + height }) })
    const p = slide.querySelector('p')!
    Object.defineProperty(p, 'getBoundingClientRect', { value: () => ({ left: 40, top: top + 200 }) })
    Object.defineProperty(p, 'getClientRects', { value: () => [{}] })
  }
  htmlIframeElements.set(shape.id, {
    contentDocument: dom.window.document, clientWidth: 1000, clientHeight: 6300, getBoundingClientRect: () => ({ left: bounds.x, top: bounds.y, right: bounds.x + bounds.w, bottom: bounds.y + bounds.h, width: bounds.w, height: bounds.h }),
    contentWindow: { location: { href: shape.props.url }, scrollX: 0, scrollY: 0 },
  } as unknown as HTMLIFrameElement)
  try {
    assert.equal(htmlShapeForSourceFile([preview, shape], 'slides.qmd', shape.id), shape)
    const read = htmlSourceLineAnchorAtCanvasPoint(shape, bounds, { x: -3500, y: 5550 })
    assert.equal(read?.anchored && read.line, 310)
    assert.equal(read?.shapeId, shape.id)
    const write = htmlSourceLineCanvasPosition(shape, bounds, 313)
    assert.ok(write?.anchored)
    assert.equal(write.shapeId, shape.id)
    assert.equal(write.canvasX, -3500)
    assert.equal(write.canvasY, 5550)
    assert.deepEqual(write.slide, { indexh: 2, indexv: 0, canvasTop: 5350, fragmentCount: 2 })
    assert.equal(shouldReuseTrackedSourceAnchor({ file: 'slides.qmd', line: 310, shapeId: preview.id, source: 'html-page', anchored: true },
      { file: 'slides.qmd', line: 310, shapeId: shape.id, source: 'html-page', anchored: true }, 2), false)
  } finally { htmlIframeElements.delete(shape.id); dom.window.close() }
})

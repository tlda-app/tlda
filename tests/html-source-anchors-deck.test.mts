import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { htmlIframeElements } from '../src/htmlIframeRegistry'
import { htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition } from '../src/htmlSourceAnchors'

test('deck anchors use the selected horizontal slide, source spans, and visible fragments', () => {
  const dom = new JSDOM(`<div class="scroll-page"><section id="first" data-index-h="0">
    <h2 data-source-line="10">First</h2></section></div>
    <div class="scroll-page"><section id="second" data-index-h="1" data-index-v="2">
    <h2 data-source-line="100">Second</h2>
    <p class="fragment" data-fragment-index="0" data-source-line="110" data-source-end-line="115">Passage</p>
    </section></div>`)
  const doc = dom.window.document
  for (const [i, slide] of [...doc.querySelectorAll('.scroll-page')].entries()) {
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
    contentDocument: doc, clientWidth: 2500, clientHeight: 1000,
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
    assert.deepEqual(source.slide, { indexh: 1, indexv: 2, fragmentCount: 1 })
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

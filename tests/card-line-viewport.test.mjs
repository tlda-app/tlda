import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { htmlIframeElements } from '../src/htmlIframeRegistry.ts'
import * as htmlSourceAnchors from '../src/htmlSourceAnchors.ts'

const { htmlSourceLineCanvasPosition, iframeViewportId, nearestMarkedLine } = htmlSourceAnchors

// A page parked for a card is drawn only in the card's own canvas view. Its
// line was placed through the main canvas's camera, so a fresh card opened a
// screenful away from the line (testing, 2026-11-16: a chapter #L270 card
// showed the section above; a Markdown #L30 card cut its target off the top).
const doc = new JSDOM(`<div class="tl-canvas"><iframe id="main"></iframe></div>
  <div class="clip-panel" data-viewport-id="doc-card-abc"><div class="tl-canvas"><iframe id="card"></iframe></div></div>`).window.document

test('a frame drawn in a card names the card\'s viewport; a frame on the canvas names none', () => {
  assert.equal(iframeViewportId(doc.getElementById('card')), 'doc-card-abc')
  assert.equal(iframeViewportId(doc.getElementById('main')), undefined)
})

test('a frame\'s canvas place is read through the camera of the viewport it is drawn in', () => {
  const source = readFileSync(new URL('../src/htmlSourceAnchors.ts', import.meta.url), 'utf8')
  const placement = source.slice(source.indexOf('function iframeCanvasPlacement'), source.indexOf('function htmlAnchorContext'))
  assert.match(placement, /const viewportId = iframeViewportId\(iframe\)/)
  assert.match(placement, /clientPointToPage\(editor as unknown as Editor, point, viewportId\)/)
  assert.match(placement, /toPage\(\{ x: rect\.left, y: rect\.top \}\)/)
})

test('a card\'s parked page resolves source lines in the parked page\'s canvas coordinates rather than the main camera\'s', () => {
  const pageDom = new JSDOM('<li data-source-line="270" data-source-end-line="270">Its sampling distribution</li>')
  const item = pageDom.window.document.querySelector('li')
  Object.defineProperty(item, 'getBoundingClientRect', { value: () => ({ left: 80, top: 3200, width: 600, height: 28 }) })
  Object.defineProperty(item, 'getClientRects', { value: () => [{}] })

  const mainCamera = { x: 565, y: -168, z: 1 }
  const cardBounds = { x: 325376, y: 0, w: 1351, h: 16535 }
  const cardScreen = { x: 106, y: 106, w: 508, h: 408 }
  const cardZoom = cardScreen.w / cardBounds.w
  let cardCamera = { x: -cardBounds.x, y: 0, z: cardZoom }

  const viewports = new Map([
    ['doc-card-abc', { get screenBounds() { return cardScreen }, get camera() { return cardCamera } }],
  ])
  globalThis.window ??= {}
  const prevEditor = globalThis.window.__tldraw_editor__
  globalThis.window.__tldraw_editor__ = {
    getViewport(id) {
      const vp = viewports.get(id)
      if (!vp) throw new Error(`No viewport registered with id "${id}".`)
      return vp
    },
    screenToPage(point, opts) {
      const vp = opts?.viewportId ? this.getViewport(opts.viewportId) : { screenBounds: { x: 0, y: 0 }, camera: mainCamera }
      return {
        x: (point.x - vp.screenBounds.x) / vp.camera.z - vp.camera.x,
        y: (point.y - vp.screenBounds.y) / vp.camera.z - vp.camera.y,
      }
    },
  }

  const cardIframe = doc.getElementById('card')
  Object.defineProperty(cardIframe, 'contentDocument', { value: pageDom.window.document, configurable: true })
  Object.defineProperty(cardIframe, 'contentWindow', {
    value: { location: { href: '/docs/proj/chapter.html' }, scrollX: 0, scrollY: 0 },
    configurable: true,
  })
  Object.defineProperty(cardIframe, 'clientWidth', { value: cardBounds.w, configurable: true })
  Object.defineProperty(cardIframe, 'clientHeight', { value: cardBounds.h, configurable: true })
  cardIframe.getBoundingClientRect = () => {
    const left = cardScreen.x + (cardBounds.x + cardCamera.x) * cardCamera.z
    const top = cardScreen.y + (cardBounds.y + cardCamera.y) * cardCamera.z
    const width = cardBounds.w * cardCamera.z
    const height = cardBounds.h * cardCamera.z
    return { left, top, right: left + width, bottom: top + height, width, height }
  }

  const mainBounds = { x: 0, y: 0, w: 800, h: 2645 }
  const mainIframe = doc.getElementById('main')
  Object.defineProperty(mainIframe, 'contentDocument', { value: pageDom.window.document, configurable: true })
  Object.defineProperty(mainIframe, 'contentWindow', {
    value: { location: { href: '/docs/proj/chapter.html' }, scrollX: 0, scrollY: 0 },
    configurable: true,
  })
  Object.defineProperty(mainIframe, 'clientWidth', { value: mainBounds.w, configurable: true })
  Object.defineProperty(mainIframe, 'clientHeight', { value: mainBounds.h, configurable: true })
  mainIframe.getBoundingClientRect = () => {
    const left = (mainBounds.x + mainCamera.x) * mainCamera.z
    const top = (mainBounds.y + mainCamera.y) * mainCamera.z
    const width = mainBounds.w * mainCamera.z
    const height = mainBounds.h * mainCamera.z
    return { left, top, right: left + width, bottom: top + height, width, height }
  }

  const cardShape = {
    id: 'shape:spatial-document-card',
    props: { w: cardBounds.w, h: cardBounds.h, source: 'chapter.qmd', url: '/docs/proj/chapter.html' },
  }
  const mainShape = {
    id: 'shape:main-canvas-page',
    props: { w: mainBounds.w, h: mainBounds.h, source: 'chapter.qmd', url: '/docs/proj/chapter.html' },
  }

  htmlIframeElements.set(cardShape.id, cardIframe)
  htmlIframeElements.set(mainShape.id, mainIframe)
  try {
    const atCard = nearestMarkedLine(cardShape, cardBounds, 270)
    assert.ok(atCard)
    assert.equal(atCard.line, 270)
    assert.ok(Math.abs(atCard.canvasX - (cardBounds.x + 80)) < 1e-6, `expected canvasX ${cardBounds.x + 80}, got ${atCard.canvasX}`)
    assert.ok(Math.abs(atCard.canvasY - (cardBounds.y + 3200)) < 1e-6, `expected canvasY ${cardBounds.y + 3200}, got ${atCard.canvasY}`)

    // After the card scrolls to the line and a late figure triggers another
    // height pass, re-reading through the card's moved camera still lands on
    // the same canvas coordinate.
    cardCamera = { x: -cardBounds.x, y: -(atCard.canvasY - 48 / cardZoom), z: cardZoom }
    const afterScroll = htmlSourceLineCanvasPosition(cardShape, cardBounds, 270)
    assert.ok(afterScroll?.anchored)
    assert.ok(Math.abs(afterScroll.canvasY - (cardBounds.y + 3200)) < 1e-6, `expected post-scroll canvasY ${cardBounds.y + 3200}, got ${afterScroll.canvasY}`)

    const atMain = htmlSourceLineCanvasPosition(mainShape, mainBounds, 270)
    assert.ok(atMain?.anchored)
    assert.ok(Math.abs(atMain.canvasX - (mainBounds.x + 80)) < 1e-6, `expected main canvasX ${mainBounds.x + 80}, got ${atMain.canvasX}`)
    assert.ok(Math.abs(atMain.canvasY - (mainBounds.y + 3200)) < 1e-6, `expected main canvasY ${mainBounds.y + 3200}, got ${atMain.canvasY}`)
  } finally {
    htmlIframeElements.delete(cardShape.id)
    htmlIframeElements.delete(mainShape.id)
    globalThis.window.__tldraw_editor__ = prevEditor
    pageDom.window.close()
  }
})

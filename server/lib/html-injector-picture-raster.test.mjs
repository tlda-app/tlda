import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

test('thumbnail raster uses exact pixel width and carries source regions from the captured geometry', async () => {
  const source = readFileSync(new URL('./html-injector.mjs', import.meta.url), 'utf8')
  const functions = source.slice(source.indexOf('  function tldaRasterSourceBoxes('), source.indexOf('  // ---- canvas marks over the slides'))
  const dom = new JSDOM('<!doctype html><div class="reveal"><div class="slides"><section id="s" data-source-file="decks/lesson.qmd"><p data-source-line="12" data-source-end-line="14">Content</p></section></div></div>')
  const { document } = dom.window
  const slide = document.getElementById('s')
  const paragraph = slide.querySelector('p')
  for (const [key, value] of Object.entries({ offsetWidth: 1290, scrollWidth: 1290, offsetHeight: 1000, scrollHeight: 1000 })) Object.defineProperty(slide, key, { value })
  slide.getBoundingClientRect = () => ({ x: 50, y: 40, left: 50, top: 40, right: 695, bottom: 540, width: 645, height: 500 })
  paragraph.getBoundingClientRect = () => ({ left: 65, top: 60, right: 165, bottom: 100, width: 100, height: 40 })
  const create = document.createElement.bind(document)
  document.createElement = name => name === 'canvas' ? { width: 0, height: 0,
    getContext: () => ({ fillRect() {}, drawImage() {} }), toDataURL: () => 'data:image/png;base64,cGl4ZWxz' } : create(name)
  const context = { document, window: { Reveal: { getCurrentSlide: () => slide } },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), XMLSerializer: dom.window.XMLSerializer,
    tldaRasterCss: async () => '', tldaReadSlideMarks: () => [],
    Image: class { set src(_) { queueMicrotask(() => this.onload()) } } }
  vm.createContext(context)
  vm.runInContext(functions, context)
  try {
    const raster = await context.tldaRasterizeCurrentSlide({ pixelWidth: 600, sourceBoxes: true })
    assert.equal(raster.clip.width, 600)
    assert.equal(raster.clip.height, Math.ceil(1000 * 600 / 1290))
    assert.equal(raster.sourceBoxes.length, 1)
    const box = raster.sourceBoxes[0]
    assert.equal(box.file, 'decks/lesson.qmd')
    assert.equal(box.line, 12)
    assert.equal(box.endLine, 14)
    assert.equal(box.left, 30 / 1290)
    assert.equal(box.top, 40 / 1000)
    assert.equal(box.width, 200 / 1290)
    assert.ok(Math.abs(box.height - 80 / 1000) < 1e-12)
    const legacy = await context.tldaRasterizeCurrentSlide({ viewportW: 700, dsf: 1 })
    assert.equal(legacy.clip.width, 645, 'existing capture geometry stays unchanged')
    assert.equal(legacy.sourceBoxes.length, 0, 'source measurement is opt-in')
  } finally { dom.window.close() }
})

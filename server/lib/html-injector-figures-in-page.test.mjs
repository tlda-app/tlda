import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

// Figures stay in the page. The bridge used to lift them onto the canvas:
// an image figure was hidden here and redrawn over the page on a plate, and
// an inline SVG got a pane over it that took the wheel. The plates trailed
// the text and the panes took the wheel from the canvas. These run the
// bridge's own reportFigures against stub figures.

const here = dirname(fileURLToPath(import.meta.url))

function reportSource() {
  const src = readFileSync(join(here, 'html-injector.mjs'), 'utf8')
  const start = src.indexOf('  function reportFigures() {')
  assert.notEqual(start, -1)
  const end = src.indexOf('  function reportMermaidDiagrams()', start)
  assert.notEqual(end, -1)
  return src.slice(start, end)
}

function run({ images = 0, inlineSvgs = [] } = {}) {
  const posted = []
  // Shaped like Quarto's output: <figure class="quarto-float"> holding an
  // <img src="…svg">, laid out with a real box, so a bridge that lifts
  // figures would find, measure and hide them.
  const imgs = Array.from({ length: images }, (_, i) => ({
    src: `https://x/fig-${i}.svg`,
    id: '',
    style: {},
    getBoundingClientRect: () => ({ width: 372, height: 296, x: 0, y: 0 }),
    offsetTop: 100 * (i + 1), offsetLeft: 0, offsetParent: null,
  }))
  const figures = imgs.map((img, i) => ({
    id: `fig-${i}`, style: {}, dataset: {},
    querySelector: sel => (sel === 'img[src$=".svg"]' ? img : null),
    closest: () => null,
    getBoundingClientRect: () => ({ width: 372, height: 329, x: 0, y: 0 }),
    offsetTop: 100 * (i + 1), offsetLeft: 0, offsetParent: null,
  }))
  const svgs = inlineSvgs.map(attrs => {
    const a = { ...attrs }
    return {
      style: {},
      getAttribute: name => (name in a ? a[name] : null),
      setAttribute: (name, value) => { a[name] = value },
      removeAttribute: name => { delete a[name] },
      attrs: a,
    }
  })
  const sandbox = {
    document: {
      querySelectorAll: sel => {
        if (sel === 'div.inlined-svg > svg') return svgs
        if (sel === 'figure.figure, figure.quarto-float') return figures
        return []
      },
    },
    window: {},
  }
  sandbox.window.parent = { postMessage: msg => posted.push(msg) }
  vm.runInNewContext(`var shapeId = 'page-0';\n${reportSource()}\nreportFigures();`, sandbox)
  return { posted, imgs, svgs }
}

test('the page reports no figures to lift, under a key, so the parent retires old figure records', () => {
  const { posted } = run({ images: 2 })
  assert.equal(posted.length, 1)
  assert.equal(posted[0].type, 'tlda-figures')
  assert.equal(posted[0].shapeId, 'page-0')
  assert.equal(typeof posted[0].figuresKey, 'string')
  assert.equal(posted[0].figures.length, 0)
})

test('image figures are left visible in the page', () => {
  const { imgs } = run({ images: 2 })
  for (const img of imgs) assert.notEqual(img.style.visibility, 'hidden')
})

test('inline SVGs still scale with their container and take no wheel pane', () => {
  const { svgs } = run({ inlineSvgs: [{ viewbox: '0 0 10 5', width: '720pt', height: '360pt' }] })
  const svg = svgs[0]
  assert.equal(svg.attrs.viewBox, '0 0 10 5')
  assert.equal(svg.style.width, '100%')
  assert.equal(svg.attrs.width, undefined)
  const source = reportSource()
  assert.ok(!source.includes('figureIdx'), 'no wrapper is tagged for transform messages')
  assert.ok(!readFileSync(join(here, 'html-injector.mjs'), 'utf8').includes('tlda-figure-transform'), 'the bridge no longer zooms a figure on request')
})

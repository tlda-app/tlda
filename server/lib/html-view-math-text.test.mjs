// The text `view` hands an agent for a chapter block. KaTeX puts each formula in the DOM three times
// (MathML text, the TeX source in an annotation, a hidden visual copy), so textContent ran them
// together: a display equation came out as "E[X]=..x.. \mathop{...} E[X]=x..", an inline t as "ttt".
// The fixture is the markup measured on the served real chapter, trimmed to its structure.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectBridge } from './html-injector.mjs'

const CHAPTER_CANDIDATES = 'h1, h2, h3, h4, li, p, figcaption, table, .math.display'

// As measured: a display equation's annotation is padded with newlines, an inline one is not.
const katex = (tex, mathml, visual, display = false) =>
  `<span class="katex"><span class="katex-mathml"><math xmlns="http://www.w3.org/1998/Math/MathML"${display ? ' display="block"' : ''}><semantics><mrow>${mathml}</mrow><annotation encoding="application/x-tex">${display ? '\n' + tex + '\n' : tex}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span class="base">${visual}</span></span></span>`
const inlineMath = (tex, mathml, visual) => `<span class="math inline">${katex(tex, mathml, visual)}</span>`
const displayMath = (tex, mathml, visual) => `<span class="math display"><span class="katex-display">${katex(tex, mathml, visual, true)}</span></span>`

const PAGE = `<!doctype html><html><body><main>
<h2>The Center Is an Expectation</h2>
<p>The expectation of a random variable is its probability-weighted average, ${displayMath('\\mathop{\\mathrm{E}}[X] = \\sum_x xP(X=x).', '<mo>E</mo><mo>[</mo><mi>X</mi><mo>]</mo><mo>=</mo><mo>∑</mo><mi>x</mi><mi>x</mi><mi>P</mi>', 'E[X]=x∑xP(X=x).')} That means summing, over the x axis, the value ${inlineMath('t', '<mi>t</mi>', 't')} at that position.</p>
<p>Plain prose with no math in it.</p>
<ul><li>A list item with ${inlineMath('\\hat\\theta', '<mover><mi>θ</mi><mo>^</mo></mover>', 'θ^')} inside.</li></ul>
<table><tr><th>quantity</th><th>value</th></tr><tr><td>${inlineMath('\\mu', '<mi>μ</mi>', 'μ')}</td><td>0.7</td></tr></table>
<span class="math display">${katex('x = 1', '<mi>x</mi>', 'x', true)}</span>
</main></body></html>`

async function measure(candidates) {
  const dom = new JSDOM(PAGE, { url: 'https://app.test/docs/p/ch.html?_tldaShape=shape:p-0', runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window
  // jsdom has no layout: give every text range a box, so words become rendered lines as in a browser.
  w.Range.prototype.getClientRects = function () { return [{ top: 10, height: 10, width: 20 }] }
  const html = injectBridge('<html><body><main><p>x</p></main></body></html>')
  const start = html.indexOf('function tldaReadableBlockText(')
  const end = html.indexOf('window.addEventListener', html.indexOf('function tldaMeasureRenderedLines('))
  assert.ok(start > 0 && end > start, 'the generated bridge carries the measurement functions')
  w.eval(html.slice(start, end))
  const result = w.eval(`tldaMeasureRenderedLines(${candidates === null ? 'null' : JSON.stringify(candidates)})`)
  w.close()
  return JSON.parse(JSON.stringify(result.blocks))
}

test('control: the fixture reproduces the measured garble through textContent', () => {
  const dom = new JSDOM(PAGE)
  const p = dom.window.document.querySelector('p')
  const squashed = p.textContent.replace(/\s+/g, ' ')
  assert.match(squashed, /\\mathop\{\\mathrm\{E\}\}\[X\] = \\sum_x xP\(X=x\)\./, 'the TeX source is in textContent beside the other copies')
  assert.match(squashed, /value ttt at that position/, 'an inline t reads "ttt"')
})

test('a chapter view reads each formula once, as TeX: display as $$..$$, inline as $..$', async () => {
  const blocks = await measure(CHAPTER_CANDIDATES)
  const para = blocks.find(b => b.tag === 'p' && b.text.startsWith('The expectation'))
  assert.equal(para.text, 'The expectation of a random variable is its probability-weighted average, $$\\mathop{\\mathrm{E}}[X] = \\sum_x xP(X=x).$$ That means summing, over the x axis, the value $t$ at that position.')
  const item = blocks.find(b => b.tag === 'li')
  assert.equal(item.text, 'A list item with $\\hat\\theta$ inside.')
})

test('table cells read formulas the same way', async () => {
  const blocks = await measure(CHAPTER_CANDIDATES)
  const table = blocks.find(b => b.tag === 'table')
  assert.equal(table.text, 'quantity | value / $\\mu$ | 0.7')
})

test('display math inside a measured block is not measured a second time; standalone display math still is', async () => {
  const blocks = await measure(CHAPTER_CANDIDATES)
  assert.equal(blocks.filter(b => b.text.includes('\\mathop{\\mathrm{E}}')).length, 1, 'the equation appears once, in its paragraph')
  const standalone = blocks.find(b => b.text === '$$x = 1$$')
  assert.ok(standalone, 'a display equation outside any other block is its own block')
})

test('a block with no math is unchanged, and a default (deck) request takes the old path byte for byte', async () => {
  const blocks = await measure(CHAPTER_CANDIDATES)
  assert.equal(blocks.find(b => b.text.startsWith('Plain prose')).text, 'Plain prose with no math in it.')
  const deck = await measure(null)
  const para = deck.find(b => b.tag === 'p' && b.text.includes('probability-weighted'))
  assert.match(para.text, /ttt/, 'the deck default is untouched: it still reads textContent')
  assert.deepEqual(Object.keys(deck[0]).sort(), ['id', 'lines', 'tag', 'text'], 'no new keys on the default shape')
})

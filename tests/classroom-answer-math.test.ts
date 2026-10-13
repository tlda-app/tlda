/**
 * Student-answer math must arrive typeset, not raw.
 *
 * A submission page is Quarto/MathJax-rendered, so an answer's math arrives as
 * `span.math` carrying raw TeX — `\(...\)` / `\[...\]` delimited on some
 * renders, bare on the current one. The answer pane is a
 * script-free document and runs no MathJax, so whatever is not typeset at
 * import stays raw beside the typeset solution. These pins assert the import
 * typesets it with the app's KaTeX — whose CSS the pane already carries from
 * the book chapter — and leaves everything else alone.
 *
 * The math spans below are verbatim from a served week-1 submission page; the
 * surrounding prose is generic.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const { answerMarkup } = await import('../src/classroom/solutionMarking')

const windows: JSDOM[] = []
after(() => { for (const w of windows) w.window.close() })

function answer(inner: string) {
  const jsdom = new JSDOM(`<!doctype html><html><body><div class="callout callout-answer" id="ans-exr-probe"><div class="callout-body"><p>${inner}</p></div></div></body></html>`, {
    url: 'https://example.invalid/docs/course/submission/homework.html',
  })
  windows.push(jsdom)
  const doc = jsdom.window.document
  const element = doc.querySelector<HTMLElement>('.callout-answer')
  if (!element) throw new Error('fixture lost its answer element')
  return { element, doc }
}

test('inline math typesets instead of arriving raw', () => {
  const { element, doc } = answer(String.raw`The result is <span class="math inline">\(1/6\)</span> here.`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /class="katex"/)
  assert.doesNotMatch(out, /\\\(1\/6\\\)/)
})

test('display math typesets in display mode', () => {
  const { element, doc } = answer(String.raw`Claim: <span class="math display">\[
1_{\ge 3}(y) = \begin{cases} 1 &amp; \text{ if } y \ge 3 \\ 0 &amp; \text{ otherwise.} \end{cases}
\]</span>`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /katex-display/)
  assert.doesNotMatch(out, /\\\[|\\\]/)
})

// One Quarto katex render form emits its TeX bare, with no delimiters; a
// delimiter-only read leaves those answer spans entirely raw.
test('bare inline math typesets instead of arriving raw', () => {
  const { element, doc } = answer(String.raw`By linearity of expectation, <span class="math inline">\mathop{\mathrm{E}}[aX+bY]=a\mathop{\mathrm{E}}X+b\mathop{\mathrm{E}}Y</span>; done.`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /class="katex"/)
})

test('bare display math typesets in display mode', () => {
  const { element, doc } = answer(String.raw`Claim: <span class="math display">\frac{n^{\text{prior}}}{n^{\text{prior}} + n}</span>`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /katex-display/)
})

test('already-typeset math is markup and is not re-read as TeX', () => {
  const { element, doc } = answer(String.raw`Done: <span class="math inline"><span class="katex"><span class="katex-html">E[X]</span></span></span>`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /E\[X\]/)
  assert.equal(out.match(/class="katex"/g)?.length, 1)
})

test('rendered math markup of another renderer is preserved, not flattened to its text', () => {
  const { element, doc } = answer(String.raw`Done: <span class="math inline"><math><msub><mi>x</mi><mi>i</mi></msub></math></span>`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /<math>/)
  assert.doesNotMatch(out, /class="katex"/)
})

test('plain text passes through with no KaTeX and the element unmodified', () => {
  const { element, doc } = answer('Just words, no math.')
  const before = element.outerHTML
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /Just words, no math\./)
  assert.doesNotMatch(out, /katex/)
  assert.equal(element.outerHTML, before)
})

test('dollars outside math spans are not math', () => {
  const { element, doc } = answer('Cost is <code>$5 and $x$</code> here.')
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /\$5 and \$x\$/)
  assert.doesNotMatch(out, /katex/)
})

test('unrenderable TeX keeps the original span', () => {
  const { element, doc } = answer(String.raw`Broken: <span class="math inline">\(\foo{bar}\)</span> kept.`)
  const out = answerMarkup(element, 'Skipper', doc)
  assert.match(out, /\\foo\{bar\}/)
  assert.doesNotMatch(out, /class="katex"/)
})

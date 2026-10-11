import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// The files under test. They default to this tree; the failing control below runs the same file against
// the injector and driver as they stand on main, by pointing these at copies of them.
const INJECTOR = process.env.VIEW_TEST_INJECTOR || './html-injector.mjs'
const DRIVER = process.env.VIEW_TEST_DRIVER || new URL('../../cli/lib/document-view-capture.mjs', import.meta.url).pathname
const { injectBridge } = await import(INJECTOR)
const katex = (tex, mathml, visual) =>
  `<span class="katex"><span class="katex-mathml"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow>${mathml}</mrow><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span class="base">${visual}</span></span></span>`
const PAGE = `<!doctype html><html><body><main>
<h2 data-source-line="10">Plain heading</h2>
<h2 data-source-line="20">Why Must <span class="math inline">${katex('X', '<mi>X</mi>', 'X')}</span> Be Nonnegative?</h2>
<p>Body.</p>
</main></body></html>`

const squash = text => String(text).replace(/\s+/g, ' ').trim()

async function loadPage() {
  const dom = new JSDOM(PAGE, { url: 'https://app.test/docs/p/ch.html?_tldaShape=shape:p-0', runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window
  w.Range.prototype.getClientRects = function () { return [{ top: 10, height: 10, width: 20 }] }
  const html = injectBridge('<html><body><main><p>x</p></main></body></html>')
  const start = html.indexOf('function tldaReadableBlockText(')
  const end = html.indexOf('window.addEventListener', html.indexOf('function tldaMeasureRenderedLines('))
  w.eval(html.slice(start, end))
  return w
}

// The page-side half of the driver's alignment check, taken from the driver's own source rather than copied:
// the callback it hands to page.evaluate to read the page's headings.
function driverDomHeadsFunction() {
  const source = readFileSync(DRIVER, 'utf8')
  const start = source.indexOf('const domHeads = await page.evaluate(')
  const end = source.indexOf('const aligned =', start)
  assert.ok(start > 0 && end > start, 'the driver reads page headings with page.evaluate before its alignment check')
  const call = source.slice(start, end)
  const open = call.indexOf('page.evaluate(') + 'page.evaluate('.length
  return call.slice(open, call.lastIndexOf(')'))
}

// The driver's alignment check, as written there: same length, and tag, source line and text equal at each index.
const aligned = (domHeads, headers) => domHeads.length === headers.length && domHeads.every((h, i) =>
  h.tag === headers[i].tag && h.sourceLine === headers[i].sourceLine && h.text === headers[i].text)

test('the headings the bridge measured align with the headings the driver reads from the page, formulas included', async () => {
  const w = await loadPage()
  const blocks = JSON.parse(JSON.stringify(w.eval('tldaMeasureRenderedLines("h1, h2, h3, h4, p")').blocks))
  const headers = blocks.filter(b => /^h[1-4]$/.test(String(b.tag))).map(b => ({ tag: b.tag, sourceLine: b.sourceLine ?? null, text: b.text }))
  const domHeads = JSON.parse(JSON.stringify(w.eval(`(${driverDomHeadsFunction()})()`)))
  assert.equal(headers.length, 2)
  assert.ok(aligned(domHeads, headers), `the driver would refuse: measured ${JSON.stringify(headers.map(h => h.text))} against page ${JSON.stringify(domHeads.map(h => h.text))}`)
})

test('control: a heading with a formula reads as repeated symbols through plain textContent, which is what made the lists differ', async () => {
  const w = await loadPage()
  const raw = [...w.document.querySelectorAll('h2')].map(h => squash(h.textContent))
  assert.match(raw[1], /Why Must XXX Be Nonnegative\?/)
})

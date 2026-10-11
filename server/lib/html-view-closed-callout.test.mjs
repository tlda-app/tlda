// A closed (collapsed) Quarto callout holds content a reader can open. Its blocks have no layout box, so the
// chapter view's measurement used to drop them, and an agent reading the text never saw them. They are kept,
// marked closed. The markup is the structure measured on the served real chapter, trimmed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectBridge } from './html-injector.mjs'
import { assembleChapterViewText } from '../../mcp-server/lib/document-view.mjs'

const CHAPTER_CANDIDATES = 'h1, h2, h3, h4, li, p, figcaption, table, .math.display'

const PAGE = `<!doctype html><html><body><main>
<h2>The Center Is an Expectation</h2>
<p>Before the callout.</p>
<div class="callout callout-style-simple callout-note no-icon callout-titled">
<div class="callout-header d-flex align-content-center collapsed" data-bs-toggle="collapse" data-bs-target=".callout-1-contents" aria-expanded="false">
<div class="callout-icon-container"><i class="callout-icon no-icon"></i></div>
<div class="callout-title-container flex-fill"><span class="screen-reader-only">Note</span>Notation Conventions</div>
</div>
<div id="callout-1" class="callout-1-contents callout-collapse collapse">
<div class="callout-body-container callout-body">
<ul>
<li>Random variables are written in <strong>uppercase</strong>: <span class="math inline">X</span>.</li>
<li>Constants are written in lowercase.</li>
</ul>
</div></div></div>
<div class="callout callout-style-simple callout-tip no-icon callout-titled">
<div class="callout-header d-flex align-content-center">
<div class="callout-title-container flex-fill"><span class="screen-reader-only">Tip</span>An open callout</div>
</div>
<div id="callout-2" class="callout-2-contents callout-collapse collapse show">
<div class="callout-body-container callout-body"><p>This one is open.</p></div></div></div>
<p>After the callouts.</p>
</main></body></html>`

// jsdom has no layout and no stylesheet: give rendered text a box, and hide what `.collapse:not(.show)` hides.
async function measure() {
  const dom = new JSDOM(PAGE, { url: 'https://app.test/docs/p/ch.html?_tldaShape=shape:p-0', runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window
  const hidden = el => !!el.closest('.collapse:not(.show)')
  w.Range.prototype.getClientRects = function () {
    const node = this.startContainer
    return hidden(node.parentElement || node) ? [] : [{ top: 10, height: 10, width: 20 }]
  }
  const realGetComputedStyle = w.getComputedStyle.bind(w)
  w.getComputedStyle = el => hidden(el) && el.classList.contains('collapse') ? { display: 'none', visibility: 'visible' } : realGetComputedStyle(el)
  const html = injectBridge('<html><body><main><p>x</p></main></body></html>')
  const start = html.indexOf('function tldaReadableBlockText(')
  const end = html.indexOf('window.addEventListener', html.indexOf('function tldaMeasureRenderedLines('))
  w.eval(html.slice(start, end))
  const result = w.eval(`tldaMeasureRenderedLines(${JSON.stringify(CHAPTER_CANDIDATES)})`)
  w.close()
  return JSON.parse(JSON.stringify(result.blocks))
}

const assemble = blocks => assembleChapterViewText({
  project: 'p', pageFile: 'ch.html', sourceFile: 'ch.qmd', sourceRevision: 'rev', buildId: 'b-1', artifactId: 'abcdef123456789',
  capturedAt: '2026-10-11T00:00:00Z', selection: { describe: 'heading "x"' }, blocks,
})

test('the bridge keeps the blocks of a closed callout, marked with its title, and gives them no layout box', async () => {
  const blocks = await measure()
  const closed = blocks.filter(b => b.closedCallout)
  assert.equal(closed.length, 2)
  assert.deepEqual(closed.map(b => b.text), ['Random variables are written in uppercase: X.', 'Constants are written in lowercase.'])
  assert.deepEqual(closed[0].closedCallout, { id: 'callout-1', title: 'Notation Conventions' }, 'the screen-reader word "Note" is not part of the title')
  assert.equal(closed[0].rect, null)
  assert.deepEqual(closed[0].lines, [])
})

test('an open callout and ordinary blocks are unchanged and unmarked', async () => {
  const blocks = await measure()
  assert.equal(blocks.find(b => b.text === 'This one is open.').closedCallout, undefined)
  assert.equal(blocks.find(b => b.text === 'Before the callout.').closedCallout, undefined)
  assert.ok(blocks.find(b => b.text === 'This one is open.').rect, 'an open callout block keeps its box')
})

test('control: without the closed-callout rule the same page drops those blocks, as the capture showed', async () => {
  const blocks = (await measure()).filter(b => !b.closedCallout)
  assert.ok(!blocks.some(b => /Random variables are written/.test(b.text)), 'the closed content is absent from the unmarked blocks')
})

test('the reader text shows a closed callout in place, marked, with its blocks in the usual form', async () => {
  const text = assemble(await measure())
  const body = text.split('\n\n').slice(1)
  assert.deepEqual(body, [
    '## The Center Is an Expectation',
    'Before the callout.',
    '[closed callout: Notation Conventions]\n- Random variables are written in uppercase: X.\n- Constants are written in lowercase.\n[end closed callout]',
    'This one is open.',
    'After the callouts.',
  ])
})

test('two adjacent closed callouts are two groups, and an untitled one reads without a colon', () => {
  const text = assemble([
    { tag: 'p', text: 'a', closedCallout: { id: 'c1', title: '' } },
    { tag: 'p', text: 'b', closedCallout: { id: 'c2', title: 'Second' } },
  ])
  assert.match(text, /\[closed callout\]\na\n\[end closed callout\]\n\n\[closed callout: Second\]\nb\n\[end closed callout\]/)
})

test('a view with no closed callouts reads exactly as before', () => {
  const text = assemble([{ tag: 'h2', text: 'H' }, { tag: 'p', text: 'x' }, { tag: 'li', text: 'y' }])
  assert.ok(!/closed callout/.test(text))
  assert.ok(text.endsWith('## H\n\nx\n\n- y'))
})

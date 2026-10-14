import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { injectBridge } from '../server/lib/html-injector.mjs'
import { sha256Hex } from '../mcp-server/lib/deck-capture.mjs'
import { CHAPTER_CANDIDATES } from '../mcp-server/lib/document-view.mjs'

const html = injectBridge(`<html><head><title>Fixture</title><style>
body { margin: 20px; font: 16px sans-serif; } main { width: 600px; }
.pane:not(.active), .callout-collapse:not(.show) { display: none; }
</style></head><body><main>
<h1 data-source-line="1">Example</h1>
<p data-source-line="2">${'Measured words in a paragraph. '.repeat(300)}</p>
<button role="tab" aria-controls="a" aria-selected="true">A</button>
<button role="tab" aria-controls="b" aria-selected="false">B</button>
<div id="a" class="pane active"><p data-source-line="3">Panel A</p></div>
<div id="b" class="pane"><p data-source-line="4">Panel B</p></div>
<div class="callout"><button class="callout-header" data-bs-toggle="collapse"><span class="callout-title-container">Note</span></button>
<div id="note" class="callout-collapse"><p data-source-line="5">Hidden explanation</p></div></div>
<h1 data-source-line="6">Next</h1><p>Not selected</p>
</main><script>
document.querySelectorAll('[role="tab"]').forEach(tab => tab.onclick = () => {
document.querySelectorAll('[role="tab"]').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === tab.getAttribute('aria-controls')));
});
document.querySelector('.callout-header').onclick = () => document.getElementById('note').classList.toggle('show');
</script></body></html>`)

test('chapter block measurement preserves readable text, anchors and pixels with fewer range queries', async t => {
  const browser = await chromium.launch({ headless: true, ...(process.env.TLDA_TEST_CHROMIUM ? { executablePath: process.env.TLDA_TEST_CHROMIUM } : {}) })
  try {
    const page = await browser.newPage()
    await page.setContent(html)
    const measure = includeLineBreaks => page.evaluate(async ({ candidates, includeLineBreaks }) => {
      const original = Range.prototype.getClientRects
      let queries = 0
      Range.prototype.getClientRects = function () { queries++; return original.call(this) }
      const started = performance.now()
      try {
        const measurement = await new Promise(resolve => {
          const requestId = 'test-lines'
          window.addEventListener('message', function handler(event) {
            if (event.data?.type !== 'tlda-rendered-lines' || event.data.requestId !== requestId) return
            window.removeEventListener('message', handler)
            resolve(event.data.measurement)
          })
          window.postMessage({ type: 'tlda-measure-rendered-lines', requestId, candidates, includeLineBreaks }, '*')
        })
        return { measurement, queries, elapsedMs: performance.now() - started }
      } finally { Range.prototype.getClientRects = original }
    }, { candidates: CHAPTER_CANDIDATES, includeLineBreaks })
    const before = await page.screenshot()
    const full = await measure(true)
    const fast = await measure(false)
    assert.deepEqual(fast.measurement.blocks.map(({ lines, ...rest }) => rest), full.measurement.blocks.map(({ lines, ...rest }) => rest))
    assert.ok(fast.queries < full.queries / 10)
    assert.equal(sha256Hex(await page.screenshot()), sha256Hex(before))
    t.diagnostic(`range queries ${full.queries} -> ${fast.queries}; settled roundtrip ${full.elapsedMs.toFixed(1)}ms -> ${fast.elapsedMs.toFixed(1)}ms`)
  } finally { await browser.close() }
})

test('real chapter CLI captures selected native tab and callout state from isolated served bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tlda-view-fixture-'))
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, 'fixture must never receive credentials')
    res.setHeader('content-type', 'text/html'); res.end(html)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const preload = join(root, 'browser.mjs')
    const playwright = pathToFileURL(createRequire(import.meta.url).resolve('playwright')).href
    await writeFile(preload, `import playwright from ${JSON.stringify(playwright)}; const { chromium } = playwright; const launch = chromium.launch.bind(chromium); chromium.launch = opts => launch({...opts, executablePath: process.env.TLDA_TEST_CHROMIUM});`)
    const started = performance.now()
    await promisify(execFile)(process.execPath, [resolve('cli/lib/document-view-capture.mjs'),
      '--server', `http://127.0.0.1:${server.address().port}`, '--project', 'fixture', '--page-file', 'chapter.html',
      '--page-sha', sha256Hex(html), '--source-revision', 'fixture-rev', '--build-id', 'fixture-build',
      '--heading', 'Example', '--state', JSON.stringify({ tab: 'B', openCallouts: ['note'] }),
      '--candidates', CHAPTER_CANDIDATES, '--out', join(root, 'capture')],
    { env: { ...process.env, TLDA_CONFIG_DIR: join(root, 'config'), TLDA_TOKEN: '', TLDA_TOKEN_READ: '',
      NODE_OPTIONS: process.env.TLDA_TEST_CHROMIUM ? `--import=${preload}` : '' }, timeout: 30000 })
    const result = JSON.parse(await readFile(join(root, 'capture/result.json'), 'utf8'))
    assert.equal(result.ok, true)
    assert.deepEqual(result.observedState, { tab: 'B', openCallouts: ['note'] })
    assert.ok(result.blocks.some(b => b.text === 'Panel B'))
    assert.ok(!result.blocks.some(b => b.text === 'Panel A'))
    assert.equal(result.identity.sourceRevision, 'fixture-rev')
    assert.ok((await readFile(join(root, 'capture/capture.png'))).length > 100)
    t.diagnostic(`real chapter CLI ${(performance.now() - started).toFixed(1)}ms`)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})

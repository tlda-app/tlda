import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { JSDOM } from 'jsdom'

test('recorded PDF backgrounds refuse linked CSS resources regardless of URL case', async () => {
  // Exercise the actual source helper. This DOM diagnostic does not render or
  // stand in for the required reader/downloaded-PDF acceptance.
  const source = readFileSync(new URL('../src/sticky/pdfAssets.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const window = new JSDOM('', { url: 'https://reader.example/' }).window
  const helpers = {}, requests = []
  runInNewContext(code, {
    exports: helpers, window, DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer, URL, atob, AbortSignal,
    require: name => name.endsWith('activeConfig') ? { STORE_HTTP: 'https://private.example/' } : { readClassroomToken: () => null },
    fetch: url => { requests.push(url); throw new Error('Recorded bytes must not be replaced by network resources') },
  })
  try {
    const embedded = '<style>p{background:URL(data:image/png;base64,AA==)}svg{filter:URL(#local)}</style><svg><use href="#local"/></svg>'
    assert.doesNotThrow(() => helpers.assertRecordedPdfResources(embedded))
    for (const css of [
      'p{background:url(https://example.invalid/old.png)}',
      'p{background:URL(https://example.invalid/old.png)}',
      '@font-face{src:URL(https://example.invalid/old.woff2)}',
      'p{background:u\\72l(https://example.invalid/old.png)}',
    ]) {
      const html = `<style>${css}</style>`
      assert.throws(() => helpers.assertRecordedPdfResources(html), /without its recorded bytes/)
      await assert.rejects(helpers.htmlForPdf(html, true), /without its recorded bytes/)
    }
    assert.match(await helpers.htmlForPdf('<style>p{color:red}</style><p>Carried answer</p>', true), /Carried answer/)
    // Both PDF preparation and the shape renderer pass through this helper.
    // HTML raw-text CSS must survive both passes, especially KaTeX's lists
    // and the first/last-child spacing that determined the recorded bounds.
    const css = '.katex .vlist > span{position:relative;height:0}body > :first-child{margin-top:0}body > :last-child{margin-bottom:0}.label::after{content:"a < b & c > d"}'
    let html = `<style>${css}</style><p>Unchanged answer</p>`
    for (let pass = 0; pass < 2; pass++) {
      html = await helpers.htmlForPdf(html, true)
      const parsed = new window.DOMParser().parseFromString(html, 'text/html')
      assert.equal(parsed.querySelector('style').textContent, css)
      assert.equal(parsed.body.textContent, 'Unchanged answer')
    }
    assert.deepEqual(requests, [])
  } finally { window.close() }
})

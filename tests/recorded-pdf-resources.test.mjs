import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

const pdfAssetsRequire = name => name.endsWith('activeConfig') ? { STORE_HTTP: 'https://private.example/' }
  : name.endsWith('html-snapshot-resources.mjs') ? { snapshotResources }
    : { readClassroomToken: () => null }

test('recorded PDF backgrounds refuse linked CSS resources regardless of URL case', async () => {
  // Exercise the actual source helper. This DOM diagnostic does not render or
  // stand in for the required reader/downloaded-PDF acceptance.
  const source = readFileSync(new URL('../src/sticky/pdfAssets.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const window = new JSDOM('', { url: 'https://reader.example/' }).window
  const helpers = {}, requests = []
  runInNewContext(code, {
    exports: helpers, window, DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer, URL, atob, AbortSignal,
    require: pdfAssetsRequire,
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

// tldraw's own cursor, as tldraw.css declares it and a carried solutions page
// background holds it: a quoted data URI whose SVG says filter='url(%23shadow)'.
const TLDRAW_CURSOR = `url("data:image/svg+xml,<svg height='32' width='32' viewBox='0 0 32 32' xmlns='http://www.w3.org/2000/svg' style='color: black;'><defs><filter id='shadow' y='-40%' x='-40%' width='180px' height='180%' color-interpolation-filters='sRGB'><feDropShadow dx='1' dy='1' stdDeviation='1.2' flood-opacity='.5'/></filter></defs><g fill='none' transform='rotate(0 16 16)' filter='url(%23shadow)'><path d='m12 24.4219v-16.015l11.591 11.619h-6.781l-.411.124z' fill='white'/><path d='m21.0845 25.0962-3.605 1.535-4.682-11.089 3.686-1.553z' fill='white'/><path d='m19.751 24.4155-1.844.774-3.1-7.374 1.841-.775z' fill='black'/><path d='m13 10.814v11.188l2.969-2.866.428-.139h4.768z' fill='black'/></g></svg>")`

test('a recorded background holding tldraw cursor data URIs is complete, and their inner fragment is not a linked resource', async () => {
  const source = readFileSync(new URL('../src/sticky/pdfAssets.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const window = new JSDOM('', { url: 'https://reader.example/' }).window
  const helpers = {}, requests = []
  runInNewContext(code, {
    exports: helpers, window, DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer, URL, atob, AbortSignal,
    require: pdfAssetsRequire,
    fetch: url => { requests.push(url); throw new Error('Recorded bytes must not be replaced by network resources') },
  })
  try {
    const css = `.tl-container{cursor:${TLDRAW_CURSOR} 12 8,default}.tl-canvas{cursor:${TLDRAW_CURSOR} 12 8,pointer}.f{filter:url(#local)}`
    const html = `<style>${css}</style><p>Returned mark</p>`
    assert.doesNotThrow(() => helpers.assertRecordedPdfResources(html))
    const prepared = await helpers.htmlForPdf(html, true)
    assert.equal(new window.DOMParser().parseFromString(prepared, 'text/html').querySelector('style').textContent, css)
    // Control: a real linked resource beside the cursor is still refused.
    const linked = `<style>${css}.p{background:url(https://example.invalid/old.png)}</style>`
    assert.throws(() => helpers.assertRecordedPdfResources(linked), /without its recorded bytes/)
    await assert.rejects(helpers.htmlForPdf(linked, true), /without its recorded bytes/)
    assert.deepEqual(requests, [])
  } finally { window.close() }
})

test('the PDF asset path carries a url() after a comment holding an apostrophe', async () => {
  const source = readFileSync(new URL('../src/sticky/pdfAssets.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const window = new JSDOM('', { url: 'https://reader.example/' }).window
  const helpers = {}, requests = []
  runInNewContext(code, {
    exports: helpers, window, DOMParser: window.DOMParser, XMLSerializer: window.XMLSerializer, URL, atob, AbortSignal, FileReader: window.FileReader,
    require: pdfAssetsRequire,
    fetch: async url => { requests.push(url); return { ok: true, blob: async () => new window.Blob(['png'], { type: 'image/png' }) } },
  })
  try {
    const html = "<style>/* don't */ .a{background:url(img/a.png)}</style><p>Answer</p>"
    const prepared = await helpers.htmlForPdf(html, false)
    assert.deepEqual(requests, ['https://reader.example/img/a.png'])
    assert.match(new window.DOMParser().parseFromString(prepared, 'text/html').querySelector('style').textContent, /\.a\{background:url\("data:image\/png;base64,[^"]+"\)\}/)
  } finally { window.close() }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

// Conversion/admission diagnostic only. Actual PDF rendering and annotation
// alignment are checked through the real Classroom hand-in/Return journey.
test('PDF answer conversion retains surrounding content and all page order, and refuses incomplete pages', async () => {
  const host = new JSDOM('', { url: 'https://reader.example/' }).window
  const source = readFileSync(new URL('../src/classroom/preparePdfAnswer.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const id = 'tlda-carried-pdf-01234567-89ab-4cde-8fab-0123456789ab'
  const input = { html: `<html><body><p>Before</p><span id="${id}"></span><p>After</p></body></html>`, cssW: 480, cssH: 200, linked: [] }
  const pdfs = [{ id, data: 'data:application/pdf;base64,JVBERi0=' }]
  const decoded = [], measured = [], exported = {}
  let fail = false, renderCalls = 0
  runInNewContext(code, { exports: exported, window: host, document: host.document, DOMParser: host.DOMParser, Uint8Array, atob,
    require: name => name.endsWith('pdfPages') ? { pdfPages: async function* (bytes, width, signal) {
      renderCalls++; assert.equal(new TextDecoder().decode(bytes), '%PDF-'); assert.equal(width, 480); signal.throwIfAborted()
      yield { src: 'data:image/png;base64,cG9ydHJhaXQ=', width, height: 640, index: 0, total: 2 }
      if (fail) throw new Error('Second page did not render')
      yield { src: 'data:image/png;base64,bGFuZHNjYXBl', width, height: 320, index: 1, total: 2 }
    } } : name.endsWith('pdfAssets') ? { assertRecordedPdfResources: html => assert.doesNotMatch(html, /<embed|<iframe|https?:/) }
      : { snapshotResources: () => ({ withDocument: async (_parent, html, layout, read) => {
        measured.push({ html, width: layout.cssW })
        const doc = new host.DOMParser().parseFromString(html, 'text/html')
        for (const image of doc.images) {
          image.decode = async () => { decoded.push(image.alt) }
          Object.defineProperty(image, 'naturalWidth', { value: 480 }); Object.defineProperty(image, 'naturalHeight', { value: image.height })
        }
        Object.defineProperty(doc.body, 'scrollHeight', { value: 1000 })
        return read(doc)
      } }) },
  })
  const convert = (items = pdfs, signal = new AbortController().signal) => exported.preparePdfAnswer(input, items, signal)
  try {
    assert.equal(await exported.preparePdfAnswer(input, undefined, new AbortController().signal), input, 'HTML-only answers keep their existing copy and bounds')
    const output = await convert()
    assert.equal(output.cssW, 480); assert.equal(output.cssH, 1000)
    const doc = new host.DOMParser().parseFromString(output.html, 'text/html')
    assert.deepEqual([...doc.body.children].map(node => node.textContent), ['Before', '', 'After'])
    assert.deepEqual([...doc.images].map(image => [image.alt, image.width, image.height]), [['PDF page 1 of 2', 480, 640], ['PDF page 2 of 2', 480, 320]])
    assert.deepEqual(decoded, ['PDF page 1 of 2', 'PDF page 2 of 2'])
    assert.equal(measured[0].width, 480); assert.deepEqual(Array.from(output.linked), [])
    assert.doesNotMatch(input.html, /<img/, 'the input snapshot is unchanged')
    fail = true; await assert.rejects(convert(), /Second page did not render/)
    assert.equal(measured.length, 1, 'a partial PDF never reaches layout or returns a snapshot')
    const count = renderCalls
    await assert.rejects(convert([{ id, data: 'https://attacker.example/file.pdf' }]), /invalid carried PDF/)
    await assert.rejects(convert([{ id: id.replace('01234567', 'aaaaaaaa'), data: pdfs[0].data }]), /no longer matches/)
    const abort = new AbortController(); abort.abort()
    await assert.rejects(convert(pdfs, abort.signal), /abort/i)
    assert.equal(renderCalls, count)
  } finally { host.close() }
})

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import * as parser from '../shared/symbolic-reading.mjs'

const require = createRequire(import.meta.url)
function load(path, dependencies, unusedImports = false) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  const exports = {}
  new Function('exports', 'require', code)(exports, id => dependencies[id] ?? (unusedImports && id.startsWith('.') ? {} : require(id)))
  return exports
}
const sha = data => createHash('sha256').update(data).digest('hex')
const a = 'a'.repeat(40), b = 'b'.repeat(40)
const author = ['import Mathlib', '-- ---- \\ref{eq:step} (sum) ----', '-- > The sum is $x+3$.', 'lemma keep (x : Nat) : x = x := rfl', '-- all comments retained', ''].join('\n')
const tex = '\\subsection{Proof of Lemma~\\ref{lem:simple}}\n\\begin{equation}\\label{eq:step}y=x\\end{equation}\nThe sum is $x+3$.\n'
const path = 'checks/main/reading.lean'
const svg = (revision, paper = tex) => {
  const matched = paper === tex
  const entry = { file: 'main.tex', path, sha256: sha(author), paperSha256: sha(paper), label: 'eq:step', part: '(sum)',
    status: matched ? 'matched' : 'differs', startLine: 2, endLine: 6, anchor: 'equation.1', paperLine: matched ? 3 : 2, y: matched ? 38 : 17 }
  const page = { project: 'example', root: 'main.tex', target: 'main', page: 4, revision, sourceRevision: revision, input: sha(revision).slice(0,40), dvi: sha('DVI-' + revision), entries: [entry] }
  return '<svg viewBox="-72 -72 612 792"><metadata id="tlda-lean-reading">' + JSON.stringify(page) + '</metadata><text>paper</text></svg>'
}

test('open and return through the ordinary card, with independent versions and stale or missing passage', async t => {
  const dom = new JSDOM('<!doctype html><div id="paper"></div><div id="overlay"></div><div id="card"></div>', { url: 'http://localhost/' })
  t.after(() => dom.window.close())
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element,
    DOMParser: dom.window.DOMParser, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: callback => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout })
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() } })
  const reading = load('../src/leanReading.ts', { '../shared/symbolic-reading.mjs': parser })
  const store = load('../src/stores/svgTextStore.ts', {})
  const eyes = load('../src/previewEye.ts', { './readabilityProfile': { getReadabilityProfile: () => ({ linkPreview: 'click' }) } })
  const result = { cards: [], centres: [], previews: [], reads: [] }
  const original = { type: 'svg-page', id: 'shape:paper', props: { compareRef: a } }
  const selection = require('@tldraw/state').atom('original page', original)
  const editor = { createShape: s => result.cards.push(s), getShape: id => id === original.id ? selection.get() : null,
    getCurrentPageShapes: () => [original], getShapePageBounds: () => ({ x: 50, y: 90, maxX: 662, w: 612, h: 792 }),
    centerOnPoint: point => result.centres.push(point) }
  const tldraw = { BaseBoxShapeUtil: class {}, T: { optional: v => v }, createShapeId: () => 'shape:card',
    useEditor: () => editor, useValue: require('@tldraw/state-react').useValue, stopEventPropagation: e => e.stopPropagation() }
  const changed = tex.replace('x+3', 'x+4')
  let corrupt = false
  const requestReading = async url => {
    result.reads.push(url)
    const q = new URL(url, 'http://localhost').searchParams
    const version = q.get('version'), file = q.get('file')
    const content = file === path ? author : version === a ? tex : changed
    return { ok: true, json: async () => ({ project: 'example', input: sha(version).slice(0, 40), sourceRevision: version, version, file, content: corrupt ? content + 'wrong' : content }) }
  }
  const common = { tldraw, '../leanReading': reading, '../leanReadingRequest': { requestReading } }
  const { LeanSourceBody } = load('../src/shapes/LeanSourceBody.tsx', { ...common, '../readingQuoteMath': load('../src/readingQuoteMath.ts', {}),
    '../stores/svgTextStore': store })
  const shared = load('../src/shapes/SharedFileBody.tsx', { tldraw, './LeanSourceBody': { LeanSourceBody } })
  const doc = load('../src/shapes/InlineDocShape.tsx', { tldraw, './SharedFileBody': shared }, true)
  const { LeanReadingLinks } = load('../src/shapes/LeanReadingLinks.tsx', { ...common, './InlineDocShape': doc, '../previewEye': eyes,
    '../wm/annotation-viewer-surface': { dispatchManagedAnnotationViewerRequest: p => result.previews.push(p), dispatchManagedAnnotationViewerHide() {} },
    '../fleet/fleet-data.mjs': { isDeviceReady: () => false } })
  const paperEl = document.querySelector('#paper'), content = { current: paperEl }
  const overlay = createRoot(document.querySelector('#overlay')), card = createRoot(document.querySelector('#card'))
  const settle = () => new Promise(resolve => setTimeout(resolve, 15))
  async function show(bytes, version) {
    paperEl.innerHTML = bytes
    paperEl.firstChild.getBoundingClientRect = () => ({ top: 0, left: 0, width: 612, height: 792 })
    await act(async () => {
      selection.set({ ...original, props: { compareRef: version } })
      store.setSvgText(original.id, bytes)
      overlay.render(React.createElement(LeanReadingLinks, { project: 'example', shapeId: original.id, svgText: bytes, columnVersion: version, content, editor, width: 612, height: 792 }))
    })
    await act(settle)
  }
  async function click(selector) {
    await act(async () => { document.querySelector(selector).click(); await settle() })
  }
  async function openCard() {
    await click('#overlay a')
    const shape = result.cards.at(-1)
    assert.equal(shape.type, 'inline-doc')
    assert.ok(shape.meta.leanReading, 'the ordinary text card retains its producing input and paper anchor')
    assert.ok(shape.x > editor.getShapePageBounds().maxX)
    await act(async () => card.render(React.createElement(shared.SharedFileBody, { ...shape.props, src: shape.props.url, reading: shape.meta.leanReading, height: 400 })))
    await act(settle)
    return shape
  }
  t.after(async () => { await act(async () => { overlay.unmount(); card.unmount() }) })
  await show(svg(a), a)
  await click('#overlay .tlda-preview-eye')
  assert.match(result.previews.at(-1).frame.srcDoc, /lemma keep/)
  const pinned = await openCard()
  assert.equal(pinned.meta.leanReading.entry.paperLine, 3)
  assert.match(document.querySelector('#card').textContent, /Quoted text matches/)
  assert.equal(document.querySelector('#card pre').textContent, author)
  await click('#card button')
  assert.deepEqual(result.centres, [{ x: 356, y: 200 }], 'exact quote baseline in the original column')
  const reads = result.reads.length
  await show(svg(a), b)
  assert.equal(document.querySelector('#overlay a'), null, 'old SVG cannot supply a link to the newly selected version')
  assert.ok(document.querySelector('#card button').disabled)
  await show('<svg/>', b)
  assert.equal(document.querySelector('#overlay a'), null)
  assert.equal(document.querySelector('#card pre').textContent, author)
  assert.equal(result.reads.length, reads)
  await show(svg(b, changed), b)
  assert.match(document.querySelector('#overlay a').textContent, /quote differs/)
  const next = await openCard()
  assert.equal(next.meta.leanReading.revision, b)
  assert.equal(next.meta.leanReading.entry.paperLine, 2)
  assert.deepEqual([...document.querySelectorAll('#card [style*="background-color"]')].map(el => el.textContent), ['4','3'])
  corrupt = true
  await assert.rejects(reading.readCompanion(pinned.meta.leanReading, requestReading), /digest differs/)
})

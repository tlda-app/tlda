import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { readingBlocksFor, readingIndex } from '../server/lib/lean-reading.mjs'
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
  // tldraw's test mode disables the cross-window preferences channel.
  process.env.NODE_ENV = 'test'
  const { useValue } = require('tldraw')
  const tldraw = { BaseBoxShapeUtil: class {}, T: { optional: v => v }, createShapeId: () => 'shape:card',
    useEditor: () => editor, useValue, stopEventPropagation: e => e.stopPropagation() }
  const changed = tex.replace('x+3', 'x+4')
  let sources = new Map()
  let corrupt = false
  const requestReading = async url => {
    result.reads.push(url)
    const q = new URL(url, 'http://localhost').searchParams
    const version = q.get('version'), file = q.get('file')
    const content = sources.get(file) ?? (file === path ? author : version === a ? tex : changed)
    return { ok: true, json: async () => ({ project: 'example', input: sha(version).slice(0, 40), sourceRevision: version, version, file, timestamp: version === a ? 1000 : 2000, content: corrupt ? content + 'wrong' : content }) }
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
  async function openCard(selector = '#overlay a') {
    await click(selector)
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
  const restored = { ...original, id: 'shape:restored', props: { compareRef: a } }
  const getShape = editor.getShape
  editor.getShape = id => id === restored.id ? restored : getShape(id)
  let reopened
  window.__shadowScrubVersion = (version, page) => { reopened = { version, page } }
  await click('#card button')
  assert.ok(reopened, 'Back to paper requests the pinned history version after the column changes')
  assert.deepEqual(reopened.version, { hash: a, timestamp: 1000 })
  assert.deepEqual([reopened.page.project, reopened.page.target, reopened.page.page], ['example', 'main', 4])
  store.setSvgText(restored.id, svg(b, changed))
  await act(async () => reopened.page.finish(restored.id))
  assert.equal(result.centres.length, 1, 'a different version never receives focus')
  await click('#card button')
  store.setSvgText(restored.id, svg(a).replace(sha('DVI-' + a), sha('rebuilt DVI')).replace('"y":38', '"y":43'))
  await act(async () => reopened.page.finish(restored.id))
  assert.deepEqual(result.centres.at(-1), { x: 356, y: 205 }, 'focus uses the reopened version’s measured quote position')
  // Mount the normal history controller and its lazy measured column. Page 4
  // of main is row 6 and starts outside the viewport.
  const dimensions = { PDF_WIDTH: 612, PDF_HEIGHT: 792, TARGET_WIDTH: 612, PAGE_GAP: 20 }
  const columnShapes = new Map()
  Object.assign(editor, {
    getShape: id => columnShapes.get(id) ?? getShape(id),
    getShapePageBounds: id => {
      const s = columnShapes.get(id)
      return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h } : { x: 50, y: 90, maxX: 662, w: 612, h: 792 }
    },
    getCurrentPageShapes: () => [original, ...columnShapes.values()],
    createShape: s => s.type === 'inline-doc' ? result.cards.push(s) : columnShapes.set(s.id, s),
    updateShape: s => columnShapes.set(s.id, { ...columnShapes.get(s.id), ...s }),
    deleteShapes: ids => ids.forEach(id => columnShapes.delete(id)),
    getViewportPageBounds: () => ({ x: -3000, y: 0, w: 500, h: 400 }),
    store: { listen: () => () => {} },
  })
  const { usePageColumn } = load('../src/hooks/usePageColumn.ts', {
    tldraw, '../layoutConstants': dimensions, '../stores': { ...store, svgViewBoxStore: new Map() },
    '../stores/pageUrlStore': { getPageFilename: () => undefined },
    '../wm/page-column-surface': { createPageColumnSurfaceRequest: p => p, pageColumnShapeMeta: () => ({}),
      createPageColumnHandleSurfaceRequest: p => p, pageColumnHandleShapeMeta: () => ({}) },
    '../wm/managed-surfaces': { requestManagedSurface: (_window, request) => request },
  })
  const metaReads = [], pageReads = []
  const { useShadowOverlay } = load('../src/hooks/useShadowOverlay.ts', {
    tldraw, './usePageColumn': { usePageColumn }, '../layoutConstants': dimensions,
    '../fleet/fleet-data.mjs': { getHumanId: () => 'fixture', getDeviceId: () => 'fixture', isDeviceReady: () => true },
    '../workshopEffects': { useWorkshopEffects: () => false }, '../fleet/identity-epoch.mjs': { readIdentityEpoch: () => 1 },
    '../../shared/document-formats.mjs': { hasSourceMapping: () => false },
    '../historyStore': { fetchShadowMeta: async (_project, hash) => {
      metaReads.push(hash)
      return { pages: 8, targets: [{ texBase: 'other', pages: 2 }, { texBase: 'main', pages: 6 }] }
    } },
  }, true)
  const paperDoc = { format: 'svg', pages: [{ shapeId: original.id, src: 'main-page-4.svg', bounds: { x: 50, y: 90, width:612, height:792 } }] }
  const history = createRoot(document.body.appendChild(document.createElement('div')))
  function History() {
    useShadowOverlay({ current: editor }, paperDoc, 'example', { current: new Set() }, { current: [] }, { current: null })
    return null
  }
  t.mock.method(globalThis, 'fetch', async url => {
    pageReads.push(url)
    return { ok: true, text: async () => svg(a).replace(sha('DVI-' + a), sha('rebuilt')).replace('"y":38', '"y":43') }
  })
  await act(async () => history.render(React.createElement(History)))
  await act(async () => window.__shadowScrubVersion({ hash: b, timestamp: 2000 }))
  await click('#card button')
  assert.deepEqual(metaReads, [b, a])
  assert.deepEqual(pageReads, ['/docs/example/history/shadow-aaaaaaa/main-page-4.svg'])
  const reopenedShape = [...columnShapes.values()].find(s => s.props.compareRef === a)
  assert.equal(reopenedShape.props.pageIndex, 5, 'history resolves the target-local page behind the sibling')
  assert.deepEqual(result.centres.at(-1), { x: reopenedShape.x + 306, y: reopenedShape.y + 115 })
  await act(async () => window.__shadowScrubVersion(null))
  await act(async () => history.unmount())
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
  const origin = pinned.meta.leanReading
  await assert.rejects(reading.readCompanion(origin, requestReading), err => {
    assert.match(err.message, /Source digest differs/)
    for (const value of [sha(author), sha(author + 'wrong'), '/history/shadow/source', path, a]) assert.ok(err.message.includes(value))
    assert.match(err.message, /Observed \d{4}-\d\d-\d\dT/)
    assert.ok(!err.message.includes('lemma keep'))
    return true
  })
  const badIdentity = async url => {
    const record = await (await requestReading(url)).json()
    return { ok: true, json: async () => ({ ...record, input: b, file: 'private-returned-text' }) }
  }
  await assert.rejects(reading.readCompanion(origin, badIdentity), err => {
    assert.ok(err.message.includes('input expected ' + origin.input + ', returned ' + b))
    assert.ok(err.message.includes('file expected ' + path + ', returned SHA-256 ' + sha('private-returned-text')))
    assert.ok(!err.message.includes('private-returned-text'))
    return true
  })
  for (const [error, visible] of [
    ['Could not read input: path does not exist in revision. private-fixture-marker', 'absent from the historical input'],
    ['private-fixture-marker'.repeat(200), 'HTTP 404. Observed'],
  ]) {
    const failed = async () => Response.json({ error }, { status: 404 })
    await assert.rejects(reading.readCompanion(origin, failed), err => {
      assert.ok(err.message.includes('HTTP 404') && err.message.includes(visible))
      assert.ok(!err.message.includes('private-fixture-marker'))
      return true
    })
  }
  // Open independent readings in author order, including two quotations that
  // share one proof and a quote for which only heading geometry was published.
  const grouped = ['-- ---- \\ref{section:g} (detail) ----', '-- > Third.', 'lemma third : True := by trivial',
    '-- > First.', '-- author note', '-- > Second.', 'lemma first : True := by trivial',
    '-- > Fourth.', 'lemma fourth : True := by trivial', '-- trailing note'].join('\n')
  const paper = ['\\section{Group}\\label{section:g}', 'First.', 'Second.', 'Third.', 'Fourth.'].join('\n')
  sources = new Map([[path, grouped], ['main.tex', paper]])
  corrupt = false
  const blocks = readingBlocksFor({ sources: [{ file: 'main.tex', content: paper }], companions: [{ file: path, content: grouped }],
    associations: [{ label: 'section:g', path, file: 'main.tex' }] })
  const identity = { project: 'example', root: 'main.tex', target: 'main', revision: a, sourceRevision: a, input: sha(a).slice(0,40) }
  const index = readingIndex(identity, blocks, [{ label: 'section:g', page: 1, yTop: 10, anchor: 'section.1' }],
    (_file, line) => line === 5 ? [] : [{ page: 1, y: line * 10 }], null, { dvi: sha('fixture render') })
  const page = { ...identity, page: 1, dvi: index.dvi, entries: index.pages[1] }
  const markup = page => '<svg viewBox="0 0 612 792"><metadata id="tlda-lean-reading">' + JSON.stringify(page) + '</metadata></svg>'
  await show(markup(page), a)
  assert.equal(document.querySelectorAll('#overlay a').length, 3)
  const expected = [['third', 40], ['first', 20], ['fourth', 10]]
  for (const [i, [name, y]] of expected.entries()) {
    const selector = '#overlay a[data-block="' + i + '"]'
    const chip = document.querySelector(selector)
    assert.equal(chip.parentElement.parentElement.style.top, y + 'px')
    assert.equal(chip.textContent, i === 2 ? 'Lean · section (source line 5)' : 'Lean')
    assert.ok(chip.previousElementSibling.classList.contains('tlda-preview-eye'))
    await act(async () => { chip.previousElementSibling.click(); await settle() })
    assert.match(result.previews.at(-1).frame.srcDoc, new RegExp('lemma ' + name))
    const shape = await openCard(selector)
    assert.equal(shape.meta.leanReading.entry.startLine, [1,4,8][i])
    assert.equal(document.querySelector('#card pre').textContent, grouped)
    assert.equal(document.querySelector('#card pre span').textContent.match(/lemma /g).length, 1)
    assert.match(document.querySelector('#card').textContent, /Quoted text matches/)
    if (i === 2) assert.match(document.querySelector('#card').textContent, /source line 5.*heading on page 1/)
    await click('#card button')
    assert.equal(result.centres.at(-1).y, 90 + y)
  }
  const legacy = { ...page, entries: [{ ...page.entries[0], endLine: grouped.split('\n').length }] }
  await show(markup(legacy), a)
  await openCard()
  assert.equal(document.querySelector('#card pre span').textContent, grouped, 'published header-wide ranges remain readable')

})

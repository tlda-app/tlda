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
    status: matched ? 'matched' : 'differs', startLine: 2, endLine: 5, anchor: 'equation.1', paperLine: 3, passageLine: 3, y: 38 }
  const page = { project: 'example', root: 'main.tex', target: 'main', page: 4, revision, sourceRevision: revision, input: sha(revision).slice(0,40), dvi: sha('DVI-' + revision), entries: [entry] }
  return '<svg viewBox="-72 -72 612 792"><metadata id="tlda-lean-reading">' + JSON.stringify(page) + '</metadata><text>paper</text></svg>'
}

test('paper citations use the column and existing pinned cards still read and return', async t => {
  const dom = new JSDOM('<!doctype html><div id="paper"></div><div id="overlay"></div><div id="card"></div><div id="viewer"></div>', { url: 'http://localhost/' })
  t.after(() => dom.window.close())
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element,
    CustomEvent: dom.window.CustomEvent, DOMParser: dom.window.DOMParser, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: callback => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout })
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() } })
  const reading = load('../src/leanReading.ts', { '../shared/symbolic-reading.mjs': parser })
  const store = load('../src/stores/svgTextStore.ts', {})
  const result = { cards: [], centres: [], previews: [], reads: [] }
  const original = { type: 'svg-page', id: 'shape:paper', props: { compareRef: a } }
  const selection = require('@tldraw/state').atom('original page', original)
  const sibling = { type: 'svg-page', id: 'shape:sibling', props: { compareRef: b } }
  const editor = { createShape: s => result.cards.push(s), getShape: id => id === original.id ? selection.get() : null,
    getCurrentPageShapes: () => [selection.get(), sibling], getShapePageBounds: id => id === sibling.id ? { x: 720, y: 125, w: 612, h: 792, maxX: 1332 } : ({ x: 50, y: 90, maxX: 662, w: 612, h: 792 }),
    centerOnPoint: point => result.centres.push(point) }
  // tldraw's test mode disables the cross-window preferences channel.
  process.env.NODE_ENV = 'test'
  const { Editor, useValue } = require('tldraw')
  const cardShape = id => result.cards.find(s => s.id === id)
  const boundsFor = editor.getShapePageBounds
  editor.getShapePageBounds = shapeOrId => {
    const id = shapeOrId?.id ?? shapeOrId
    const s = cardShape(id)
    return s ? { x: s.x, y: s.y, w: s.props.w, h: s.props.h, maxX: s.x+s.props.w } : boundsFor(id)
  }
  const shapeFor = editor.getShape
  editor.getShape = id => cardShape(id) ?? shapeFor(id)
  let selected = [], camera = { x: 0, y: 0, z: 1 }, count = 0
  Object.assign(editor, {
    markHistoryStoppingPoint() {}, select(id) { selected = [id] },
    getOnlySelectedShapeId: () => selected.length === 1 ? selected[0] : null, getSelectedShapeIds: () => selected, getCurrentPageId: () => 'page:workspace',
    getCamera: () => camera, setCamera: c => { camera = c },
    getViewportScreenBounds: () => ({ width: window.innerWidth, height: window.innerHeight }),
    getBaseZoom: () => 1, options: { zoomToFitPadding: 32 }, zoomToBounds: Editor.prototype.zoomToBounds,
    _cameraOptions: { __unsafe__getWithoutCapture: () => ({ isLocked: false, zoomSteps: [0.1,1,8] }) },
    deleteShapes(ids) { result.cards = result.cards.filter(s => !ids.includes(s.id)) },
  })
  document.elementsFromPoint = () => []
  const tldraw = { BaseBoxShapeUtil: class {}, T: { optional: v => v }, HTMLContainer: 'div', createShapeId: id => 'shape:' + (id ?? 'card' + ++count),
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
  // The shared leaf the published reader uses, and the current build's \Cref names.
  const leanSource = load('../src/classroom/paperLeanSource.tsx', { '../../shared/lean-highlight.mjs': require('../shared/lean-highlight.mjs') })
  const leanCard = load('../src/classroom/paperLeanCard.ts', { tldraw, './paperLeanSource': leanSource })
  const citation = load('../src/classroom/paperLeanCitation.tsx', { './paperLeanSource': leanSource, './paperLean.css': {} })
  const crefNames = { 'eq:step': 'Equation (1)' }
  const docInfo = { fetchCrefNames: async () => crefNames }
  const common = { tldraw, '../leanReading': reading, '../leanReadingRequest': { requestReading },
    '../classroom/paperLeanSource': leanSource, '../classroom/paperLeanCitation': citation, '../classroom/paperLeanCard': leanCard, '../docInfoCache': docInfo }
  const { LeanSourceBody } = load('../src/shapes/LeanSourceBody.tsx', { ...common, '../readingQuoteMath': load('../src/readingQuoteMath.ts', {}),
    '../stores/svgTextStore': store })
  const shared = load('../src/shapes/SharedFileBody.tsx', { tldraw, './LeanSourceBody': { LeanSourceBody } })
  const doc = load('../src/shapes/InlineDocShape.tsx', { ...common, './SharedFileBody': shared,
    '../../shared/doc-place.mjs': { parseDocPlace: () => null }, '../authToken': { appendToken: url => url },
    './DocumentDownloadButton': { DocumentDownloadButton: () => null } }, true)
  const visibility = load('../src/paperLeanVisibility.ts', {})
  const paperLeanJump = load('../src/paperLeanJump.ts', {
    '../shared/paper-lean-anchor.mjs': await import('../shared/paper-lean-anchor.mjs'),
    './htmlIframeRegistry': { htmlIframeElements: new Map() },
    './html-page-navigation-helpers': { ANCHOR_RESOLVE_TIMEOUT_MS: 60_000 },
    './paperLeanVisibility': visibility,
  })
  const jumps = []
  const { LeanReadingLinks } = load('../src/shapes/LeanReadingLinks.tsx', {
    ...common, '../paperLeanVisibility': visibility, './HtmlPageShape': { showNavigateToast: assert.fail },
    '../paperLeanJump': { ...paperLeanJump, jumpToPaperLeanEntry: (_editor, place) => jumps.push(place.label) },
  })
  const paperEl = document.querySelector('#paper'), content = { current: paperEl }
  const overlay = createRoot(document.querySelector('#overlay')), card = createRoot(document.querySelector('#card'))
  const renderCard = async shape => {
    await act(async () => card.render(new doc.InlineDocShapeUtil().component(shape)))
    await act(settle)
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 15))
  // The card's file, as the shared leaf lays it out: each line's text after its number.
  const cardRows = () => new dom.window.DOMParser().parseFromString(document.querySelector('#card iframe').getAttribute('srcdoc'), 'text/html').querySelectorAll('pre .l')
  const cardFile = () => [...cardRows()].map(row => row.textContent.slice(row.querySelector('.n').textContent.length).replace(/^ $/, ''))
  const citedLines = () => [...cardRows()].filter(row => row.classList.contains('c')).map(row => Number(row.querySelector('.n').textContent))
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
  async function openCard(bytes = svg(a), offsetY = 38, entryIndex = 0) {
    const page = reading.readingPage('example', bytes)
    const shapeId = doc.createReadingCard(editor, reading.paperLink(page, page.entries[entryIndex], original.id), offsetY)
    const shape = editor.getShape(shapeId)
    assert.equal(shape.type, 'inline-doc')
    assert.ok(shape.meta.leanReading)
    await renderCard(shape)
    return shape
  }
  t.after(async () => { await act(async () => { overlay.unmount(); card.unmount() }) })
  await show(svg(a))
  assert.equal(document.querySelector('#overlay .paper-lean-citation'), null, 'a missing column supplies no source-card fallback')
  let unregister
  await act(async () => {
    unregister = visibility.registerPaperLeanEditor(editor, 'example', [{
      paperLeanEntries: [{ target: 'main', label: 'eq:step' }],
    }])
  })
  t.after(unregister)
  await show(svg(a))
  assert.equal(document.querySelector('#overlay .paper-lean-citation').textContent, 'Lean · Equation (1)')
  assert.equal(document.querySelector('#overlay .tlda-preview-eye'), null)
  await click('#overlay .paper-lean-citation')
  assert.deepEqual(jumps, ['eq:step'])
  assert.deepEqual(result.cards, [])
  await show(svg(a), a)
  assert.equal(document.querySelector('#overlay .paper-lean-citation'), null, 'history does not redirect to the live Lean column')
  const pinned = await openCard()
  assert.equal(pinned.meta.leanReading.entry.paperLine, 3)
  assert.match(document.querySelector('#card').textContent, /Quoted text matches/)
  assert.deepEqual(cardFile(), author.split('\n').slice(0, -1))
  assert.deepEqual(citedLines(), [2, 3, 4, 5])
  assert.equal((await openCard()).id, pinned.id)
  await click('#card button')
  assert.deepEqual(result.centres, [{ x: 356, y: 200 }], 'exact quote baseline in the original column')
  const reads = result.reads.length
  await show(svg(a), b)
  assert.equal(document.querySelector('#overlay .paper-lean-citation'), null, 'old SVG cannot supply a link to the newly selected version')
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
    './columnHandle': load('../src/hooks/columnHandle.ts', {}),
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
  assert.equal(document.querySelector('#overlay .paper-lean-citation'), null)
  assert.deepEqual(cardFile(), author.split('\n').slice(0, -1))
  assert.equal(result.reads.length, reads)
  await show(svg(b, changed), b)
  const next = await openCard(svg(b, changed))
  assert.equal(next.meta.leanReading.revision, b)
  assert.equal(next.meta.leanReading.entry.paperLine, 3)
  await click('#card button')
  assert.deepEqual(result.centres.at(-1), { x: 356, y: 200 }, 'differing quote at its unique coordinate')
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
  const expected = [['third', 40], ['first', 20], ['fourth', 10]]
  await show(markup(page), a)
  for (const [i, [, y]] of expected.entries()) {
    const shape = await openCard(markup(page), y, i)
    assert.equal(shape.meta.leanReading.entry.startLine, [1,4,8][i])
    assert.deepEqual(cardFile(), grouped.split('\n'))
    const cited = citedLines().map(line => grouped.split('\n')[line - 1]).join('\n')
    assert.equal(cited.match(/lemma /g).length, 1)
    assert.match(document.querySelector('#card').textContent, /Quoted text matches/)
    if (i === 2) assert.match(document.querySelector('#card').textContent, /source line 5.*heading on page 1/)
    await click('#card button')
    assert.equal(result.centres.at(-1).y, 90 + y)
  }
  const legacy = { ...page, entries: [{ ...page.entries[0], endLine: grouped.split('\n').length }] }
  await show(markup(legacy), a)
  await openCard(markup(legacy))
  assert.deepEqual(citedLines(), grouped.split('\n').map((_, index) => index + 1), 'published header-wide ranges remain readable')

})

test('the last Lean block ends at the file\'s last line, not after its final newline', async () => {
  const { parseSymbolicBlocks } = await import('../shared/symbolic-reading.mjs')
  const content = '-- ---- \\ref{a} (x) ----\ntheorem a : True := trivial\n\n-- ---- \\ref{b} (y) ----\ntheorem b : True := trivial\n'
  assert.deepEqual(parseSymbolicBlocks(content).map(block => [block.label, block.startLine, block.endLine]), [['a', 1, 3], ['b', 4, 5]])
  assert.deepEqual(parseSymbolicBlocks(content.slice(0, -1)).map(block => block.endLine), [3, 5], 'without a final newline')
})

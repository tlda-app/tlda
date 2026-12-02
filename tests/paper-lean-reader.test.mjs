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

test('open and return through the ordinary card, with independent versions and stale or missing passage', async t => {
  const dom = new JSDOM('<!doctype html><div id="paper"></div><div id="overlay"></div><div id="card"></div><div id="viewer"></div>', { url: 'http://localhost/' })
  t.after(() => dom.window.close())
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Element: dom.window.Element,
    CustomEvent: dom.window.CustomEvent, DOMParser: dom.window.DOMParser, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: callback => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout })
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() } })
  const reading = load('../src/leanReading.ts', { '../shared/symbolic-reading.mjs': parser })
  const store = load('../src/stores/svgTextStore.ts', {})
  const eyes = load('../src/previewEye.ts', { './readabilityProfile': { getReadabilityProfile: () => ({ linkPreview: 'click' }) } })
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
  let digestWork
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle)
  t.mock.method(crypto.subtle, 'digest', (...args) => digestWork = originalDigest(...args))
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
  const wm = load('../src/wm/managed-surfaces.ts', { '../../packages/tldraw-wm/src/managed-surfaces.ts': load('../packages/tldraw-wm/src/managed-surfaces.ts', {}) })
  const surface = load('../src/wm/annotation-viewer-surface.ts', { './managed-surfaces.ts': wm }, true)
  const frames = load('../src/overlays/SlideIframePreview.tsx', common, true)
  const { AnnotationViewer } = load('../src/overlays/AnnotationViewer.tsx', { ...common, './SlideIframePreview': frames,
    '../wm/managed-surfaces': wm, '../wm/annotation-viewer-surface': surface, '../shapes/InlineDocShape': doc,
    '../shapes/fleet-chat-markdown-open': load('../src/shapes/fleet-chat-markdown-open.ts', { './InlineDocShape': doc }, true),
    '../readabilityProfile': { getReadabilityProfile: () => ({}) }, '../preferences': { subscribePref: () => () => {} },
    '../shapes/document-pages': { sendCanvasPageShapesToBack() {} }, '../wm/fleet-hud-state': { suppressFleetHudCameraTracking() {} },
    '../spatialDocumentWorld': { spatialWorldDocuments: () => [], currentSpatialDocument: () => null },
    '../placeStack': { recordPlaceDeparture() {} }, './annotation-viewer-event-ownership': { annotationViewerCanvasOwnsEvent: () => false } }, true)
  const paperLeanJump = load('../src/paperLeanJump.ts', {
    '../shared/paper-lean-anchor.mjs': await import('../shared/paper-lean-anchor.mjs'),
    './htmlIframeRegistry': { htmlIframeElements: new Map() },
    './paperLeanVisibility': load('../src/paperLeanVisibility.ts', {}),
  })
  const { LeanReadingLinks } = load('../src/shapes/LeanReadingLinks.tsx', { ...common, './InlineDocShape': doc, './HtmlPageShape': { getHtmlHeadingY: () => undefined },
    '../paperLeanJump': paperLeanJump, '../previewEye': eyes,
    '../wm/annotation-viewer-surface': surface,
    '../fleet/fleet-data.mjs': { isDeviceReady: () => true, getHumanId: () => 'fixture-reader', getDeviceId: () => 'fixture-device' } })
  const paperEl = document.querySelector('#paper'), content = { current: paperEl }
  const overlay = createRoot(document.querySelector('#overlay')), card = createRoot(document.querySelector('#card'))
  const viewer = createRoot(document.querySelector('#viewer'))
  await act(async () => viewer.render(React.createElement(AnnotationViewer, { mainEditor: editor })))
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
  async function openCard(selector = '#overlay .paper-lean-citation') {
    await click(selector)
    const shape = result.cards.at(-1)
    assert.equal(shape.type, 'inline-doc')
    assert.ok(shape.meta.leanReading, 'the ordinary text card retains its producing input and paper anchor')
    assert.ok(shape.x > editor.getShapePageBounds().maxX)
    await renderCard(shape)
    return shape
  }
  t.after(async () => { await act(async () => { overlay.unmount(); card.unmount(); viewer.unmount() }) })
  // The current build's page names its citation as \Cref prints it; a
  // comparison column, whose build that map does not describe, does not.
  await show(svg(a))
  assert.equal(document.querySelector('#overlay .paper-lean-citation').textContent, 'Lean · Equation (1)')
  await show(svg(a), a)
  assert.equal(document.querySelector('#overlay .paper-lean-citation').textContent, 'Lean')
  const press = (element, type) => element.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, clientX: 10, clientY: 10 }))
  const paperIds = () => editor.getCurrentPageShapes().filter(s => s.type === 'svg-page').map(s => [s.id, s.props.compareRef, editor.getShapePageBounds(s.id)])
  for (const [width, height, initialZoom] of [
    [1024,768,'fit'], [1024,768,1], [1600,900,0.7], [1120,760,0.5], [1600,900,1], [1120,760,1],
    [1120,760,'fit'], [1600,900,'fit'], [3440,1440,'fit'], [3440,1440,1], [3440,1440,1.5],
  ]) {
    window.innerWidth = width; window.innerHeight = height
    for (const action of ['link','eye']) {
      camera = { x: 47, y: -15, z: initialZoom === 'fit' ? 1 : initialZoom }
      if (initialZoom === 'fit') editor.zoomToBounds({ x: 50, y: 90, w: 1282, h: 827 }, { immediate: true })
      const { x: fromX, y: fromY, z: fromZ } = camera
      const departure = { x: fromX, y: fromY, z: fromZ }
      const papers = paperIds()
      let shape
      if (action === 'link') shape = await openCard()
      else {
        // Immediate resolved source. Observe the actual managed viewer pre
        // without a delay, iframe load event, or injected document content.
        await act(async () => { document.querySelector('#overlay .tlda-preview-eye').click() })
        const preview = document.querySelector('.annotation-viewer-canvas pre')
        assert.ok(preview.textContent, 'loading and verified states both paint text')
        await act(async () => { await digestWork })
        assert.match(preview.textContent, /lemma keep/)
        await act(async () => { press(preview, 'pointerdown'); press(preview, 'pointerup') })
        await click('button[aria-label="Open document"]')
        assert.equal(document.querySelector('.annotation-viewer-open-status'), null)
        shape = result.cards.at(-1)
        await renderCard(shape)
      }
      assert.deepEqual(selected, [shape.id])
      assert.equal(shape.x, editor.getShapePageBounds(sibling.id).maxX + 16)
      assert.deepEqual([camera.x,camera.y,camera.z], [departure.x,departure.y,departure.z], 'opening preserves the reading view')
      const visible = () => {
        const x = (shape.x + camera.x)*camera.z, y = (shape.y + camera.y)*camera.z
        return [Math.max(0,Math.min(width,x+shape.props.w*camera.z)-Math.max(0,x)),
          Math.max(0,Math.min(height,y+shape.props.h*camera.z)-Math.max(0,y))]
      }
      const initial = visible()
      // Exercise the ordinary canvas camera controls as a reader would when
      // the side card is outside the view. This move belongs to the reader.
      editor.zoomToBounds(editor.getShapePageBounds(shape.id), { targetZoom: 1, immediate: true })
      assert.deepEqual(visible(), [576,420])
      const readingCamera = { x: camera.x, y: camera.y, z: camera.z }
      assert.deepEqual(cardFile(), author.split('\n').slice(0, -1))
      assert.deepEqual(paperIds(), papers)
      const dismiss = initialZoom === 1 ? 'Escape' : 'Close'
      await act(async () => {
        if (dismiss === 'Close') press(document.querySelector('#card [title="Close"]'), 'pointerdown')
        else window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.deepEqual([camera.x,camera.y,camera.z], Object.values(readingCamera), 'closing preserves the reader’s own pan/zoom')
      assert.equal(document.querySelector('.annotation-viewer-return-hud'), null)
      assert.equal(editor.getShape(shape.id), null)
      assert.deepEqual(paperIds(), papers)
      t.diagnostic(width+'×'+height+' '+initialZoom+' ('+fromZ.toFixed(3)+'×) '+action+': immediately visible '+initial.map(n=>n.toFixed(1)).join('×')
        +'; reader fit '+visible().join('×')+'; '+dismiss+' at reader camera '+JSON.stringify(readingCamera))
    }
    if (initialZoom === 'fit' || width === 3440 && initialZoom === 1) {
      // Dismiss directly from the comparison without a reader camera move.
      // The Close control is on the right edge. Escape also works when that
      // edge lies beyond the viewport.
      if (initialZoom === 'fit') editor.zoomToBounds({ x: 50, y: 90, w: 1282, h: 827 }, { immediate: true })
      else editor.setCamera({ x: 47, y: -15, z: initialZoom })
      const before = { ...camera }, papers = paperIds()
      const card = await openCard()
      const rightEdgeVisible = (card.x + card.props.w + camera.x) * camera.z <= width
      await act(async () => {
        if (rightEdgeVisible) press(document.querySelector('#card [title="Close"]'), 'pointerdown')
        else window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.equal(editor.getShape(card.id), null)
      assert.deepEqual({ ...camera }, before)
      assert.deepEqual(paperIds(), papers)
      t.diagnostic(width+'×'+height+' '+initialZoom+' immediate '+(rightEdgeVisible ? 'Close' : 'Escape')+' kept both paper versions and comparison camera')
    }
  }
  const pinned = await openCard()
  assert.equal(pinned.meta.leanReading.entry.paperLine, 3)
  assert.match(document.querySelector('#card').textContent, /Quoted text matches/)
  assert.deepEqual(cardFile(), author.split('\n').slice(0, -1))
  assert.deepEqual(citedLines(), [2, 3, 4, 5])
  // One citation, one card: opening it again returns the card already open.
  const cards = result.cards.length
  await click('#overlay .paper-lean-citation')
  assert.equal(result.cards.length, cards)
  assert.deepEqual(selected, [pinned.id])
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
  assert.equal(document.querySelector('#overlay .paper-lean-warning').getAttribute('aria-label'), 'The quotation differs from the paper.')
  const next = await openCard()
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
  await show(markup(page), a)
  assert.equal(document.querySelectorAll('#overlay .paper-lean-citation').length, 3)
  const expected = [['third', 40], ['first', 20], ['fourth', 10]]
  for (const [i, [name, y]] of expected.entries()) {
    const selector = '#overlay .paper-lean-citation[data-block="' + i + '"]'
    const chip = document.querySelector(selector)
    // Centred on the passage's line, as the reader's 20px lozenge is.
    assert.equal(chip.parentElement.style.top, (y - 10) + 'px')
    assert.equal(chip.textContent, 'Lean')
    assert.ok(chip.previousElementSibling.classList.contains('tlda-preview-eye'))
    await act(async () => { chip.previousElementSibling.click(); await settle() })
    await act(async () => { await digestWork })
    assert.match(document.querySelector('.annotation-viewer-canvas pre').textContent, new RegExp('lemma ' + name))
    const shape = await openCard(selector)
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
  await openCard()
  assert.deepEqual(citedLines(), grouped.split('\n').map((_, index) => index + 1), 'published header-wide ranges remain readable')

})

test('the last Lean block ends at the file\'s last line, not after its final newline', async () => {
  const { parseSymbolicBlocks } = await import('../shared/symbolic-reading.mjs')
  const content = '-- ---- \\ref{a} (x) ----\ntheorem a : True := trivial\n\n-- ---- \\ref{b} (y) ----\ntheorem b : True := trivial\n'
  assert.deepEqual(parseSymbolicBlocks(content).map(block => [block.label, block.startLine, block.endLine]), [['a', 1, 3], ['b', 4, 5]])
  assert.deepEqual(parseSymbolicBlocks(content.slice(0, -1)).map(block => block.endLine), [3, 5], 'without a final newline')
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import { Store, StoreSchema, createRecordType } from '@tldraw/store'
import * as helpers from '../src/html-page-navigation-helpers.ts'
import { parseDocPlaceFragment } from '../shared/doc-place.mjs'
import { documentPreviewTarget } from '../src/fleet/reference-preview.mjs'

const source = readFileSync(new URL('../src/shapes/HtmlPageShape.tsx', import.meta.url), 'utf8')
const sourceAst = ts.createSourceFile('HtmlPageShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const compile = text => ts.transpileModule(text, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
} }).outputText
function productionFunction(name) {
  const declaration = sourceAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, `production function ${name} exists`)
  return new Function(compile(declaration.getText(sourceAst)) + `\nreturn ${name}`)()
}
function moduleAt(path, dependencies = {}) {
  const exports = {}
  const require = name => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`)
    return dependencies[name]
  }
  new Function('exports', 'require', compile(readFileSync(new URL(path, import.meta.url), 'utf8')))(exports, require)
  return exports
}
const registry = moduleAt('../src/htmlIframeRegistry.ts')
const anchors = moduleAt('../src/htmlSourceAnchors.ts', {
  './htmlIframeRegistry': registry,
  './sourceLocation': moduleAt('../src/sourceLocation.ts'),
  './wm/viewport-coordinates': {
    clientPointToPage: (editor, point, viewportId) => editor.screenToPage(point, viewportId ? { viewportId } : undefined),
  },
})
// The reader's Link previews setting, as src/previewEye.ts reads it.
let linkPreviewSetting = 'click'
const previewEye = moduleAt('../src/previewEye.ts', {
  './readabilityProfile': { getReadabilityProfile: () => ({ linkPreview: linkPreviewSetting }) },
})
const places = moduleAt('../src/slideFramePlace.ts', {
  './htmlSourceAnchors': anchors,
  './htmlIframeRegistry': registry,
})

// Execute the production resolver and message branches. These are focused
// regressions; a real app/browser run remains the integration acceptance check.
function harness({ body = '', anchorY = 99, layoutDocview = false, targetPath = '/docs/course/page.html' } = {}) {
  const dom = new JSDOM(body, { url: `https://app.example.test${targetPath}` })
  const target = { id: 'shape:target', typeName: 'shape', type: 'html-page', parentId: 'page:one', x: 10, y: 20,
    props: { url: targetPath, source: 'page.qmd', w: 800, h: 1200 } }
  const calls = { opened: [], centers: [], decks: [], previews: [], docviews: [], created: [], renavigated: [], resolved: [], viewerRequests: [], viewerHides: 0, legacyEvents: [] }
  const timers = [], polls = []
  const panel = { id: 'shape:docview', typeName: 'shape', type: 'fleet-docview', isLocked: false,
    props: { w: 400, h: 300, page: 0, label: '', targetShapeId: '', useFullBounds: false, yTop: 0, yBottom: 0 } }
  const shapeType = createRecordType('shape', { scope: 'document', validator: { validate: value => value } })
  const store = new Store({ schema: StoreSchema.create({ shape: shapeType }), props: {} })
  store.put(layoutDocview ? [target, panel] : [target])
  const cancel = list => fn => { const index = list.indexOf(fn); if (index >= 0) list.splice(index, 1) }
  const editor = {
    store,
    getShape: id => store.get(id), getShapePageBounds: () => ({ x: 10, y: 20, w: 800, h: 1200 }),
    run: fn => store.atomic(fn),
    updateShape(update) {
      assert.equal(update.id, panel.id)
      const current = store.get(update.id)
      assert.ok(current, 'the panel exists before a navigation write')
      store.put([{ ...current, ...update, props: { ...current.props, ...update.props } }])
      if (update.props) calls.docviews.push(update.props)
    },
    screenToPage: point => ({ x: point.x / 2, y: point.y / 2 }),
    getCurrentPageId: () => 'page:one', getViewportPageBounds: () => ({ h: 1000, center: { x: 400, y: 500 } }),
    centerOnPoint: point => calls.centers.push(point),
  }
  const frame = {
    contentDocument: dom.window.document, contentWindow: dom.window, clientHeight: 1200,
    clientWidth: 800, offsetWidth: 800,
    getBoundingClientRect: () => ({ left: 20, top: 40, right: 1620, bottom: 2440, width: 1600, height: 2400 }),
  }
  registry.htmlIframeElements.set(target.id, frame)
  const deps = {
    ...helpers, ...anchors, ...places, ...registry, ...previewEye, parseDocPlaceFragment,
    htmlHeadingPositions: new Map([[target.id, { intro: anchorY }]]),
    editor, shape: target, iframeRef: { current: frame },
    window: { location: dom.window.location, innerWidth: 1280, innerHeight: 800, open: (...args) => calls.opened.push(args), dispatchEvent: evt => calls.legacyEvents.push(evt?.type || evt) },
    document: dom.window.document,
    PDF_HEIGHT: 792,
    isHtmlPageShapeRecord: record => Boolean(record && record.type === 'html-page'),
    activeFleetDocview: () => layoutDocview ? store.get(panel.id) : null,
    docLinkHoverTimerRef: { current: null }, docLinkOutTimerRef: { current: null },
    isDeviceReady: () => true, getHumanId: () => 'fleet:skip', getDeviceId: () => 'dev-test',
    dispatchManagedAnnotationViewerRequest: req => { calls.viewerRequests.push(req) },
    hideSlide: () => { calls.viewerHides += 1 },
    clearPageLinkHover() {}, navigateDedupe: { shouldHandle: () => true },
    setTimeout: fn => { timers.push(fn); return fn }, clearTimeout: cancel(timers),
    setInterval: fn => { polls.push(fn); return fn }, clearInterval: cancel(polls),
    memberLayoutDocview: () => layoutDocview ? store.get(panel.id) : null,
    isFleetDocviewShapeRecord: productionFunction('isFleetDocviewShapeRecord'),
    updateFleetDocview: productionFunction('updateFleetDocview'),
    linkPeekTracker: helpers.createLinkPeekTracker(),
    recordPlaceDeparture() {}, recordHtmlNavigationStart() {}, recordHtmlNavigationEnd() {},
    goToDeckPlace: place => { calls.decks.push(place); return true },
    postPaneActivationToShapeIframes() {}, pendingPaneActivations: new Map(), PANE_ACTIVATION_RETRY_MS: 10000,
    pageLinkHoverSeqRef: { current: 1 }, pageLinkHoverTimerRef: { current: null },
    topLevelChipRect: () => ({ left: 10, top: 20, width: 30, height: 10 }),
    showAnySlidePreview: async href => { calls.previews.push(href) },
    bookMembershipForLinks: async () => [],
    resolveSlideFrame: async (path, place) => { calls.resolved.push({ path, place }); return { deck: true, at: { indexh: 2, indexv: 0 } } },
    require: name => {
      assert.equal(name, './FleetPillShape')
      return { createTemporaryMarkdownColumn: async (...args) => { calls.created.push(args) } }
    },
    renavigate: data => calls.renavigated.push(data),
  }
  const positionStart = source.indexOf('function htmlLinkPosition(')
  const positionEnd = source.indexOf('\n/** Clean up', positionStart)
  deps.htmlLinkPosition = new Function(...Object.keys(deps), compile(source.slice(positionStart, positionEnd)) + '\nreturn htmlLinkPosition')(...Object.values(deps))
  const branch = (type, next) => {
    const start = source.indexOf(`      if (e.data?.type === '${type}') {`)
    const end = source.indexOf(`      if (e.data?.type === '${next}') {`, start)
    assert.ok(start >= 0 && end > start)
    return new Function(...Object.keys(deps), compile(`return (e) => { ${source.slice(start, end)} }`))(...Object.values(deps))
  }
  const navigate = branch('tlda-navigate', 'tlda-navigate-rel')
  const hover = branch('tlda-page-link-hover', 'tlda-page-link-out')
  const docLinkStart = source.indexOf('      const htmlDocLinkBounds = () => {')
  const docLinkEnd = source.indexOf("      if (e.data?.type === 'tlda-touches') {", docLinkStart)
  assert.ok(docLinkStart >= 0 && docLinkEnd > docLinkStart)
  const docLinkMessage = new Function(...Object.keys(deps), compile(`return (e) => { ${source.slice(docLinkStart, docLinkEnd)} }`))(...Object.values(deps))
  return { calls, polls, timers, target, editor, frame, doc: dom.window.document,
    position: anchor => deps.htmlLinkPosition(editor, target, anchor),
    navigate: data => navigate({ data: { type: 'tlda-navigate', shapeId: target.id, ...data } }),
    hover: async data => { hover({ data: { type: 'tlda-page-link-hover', eyeTrigger: 'click', ...data } }); for (const fn of timers.splice(0)) fn(); await new Promise(resolve => setImmediate(resolve)) },
    docLink: data => docLinkMessage({ data: { shapeId: target.id, ...data } }),
    flushTimers: () => { for (const fn of timers.splice(0)) fn() },
    close: () => { registry.htmlIframeElements.delete(target.id); dom.window.close() },
  }
}

test('workspace links open in a browser tab before document matching or creation', () => {
  const ui = harness()
  try {
    for (const [targetPath, anchor] of [['/?project=other', null], ['/docs/other/app/lesson.html', 'intro'], ['/docs/other/app/lesson.html', null]]) {
      assert.equal(helpers.findNavigateTargetShape([ui.target], null, ui.target.id, targetPath), null)
      ui.navigate({ targetPath, targetFile: targetPath.endsWith('.html') ? 'lesson.html' : null, anchor })
      assert.deepEqual(ui.calls.opened.at(-1), [`${targetPath}${anchor ? `#${anchor}` : ''}`, '_blank'])
    }
    assert.equal(ui.calls.centers.length, 0)
    assert.equal(helpers.findNavigateTargetShape([ui.target], null, ui.target.id), ui.target, 'same-document anchors still resolve')
  } finally { ui.close() }
})

test('full paths distinguish projects and historical builds with the same basename', () => {
  const shapes = ['/docs/one/page.html', '/docs/two/page.html', '/docs/two/history/shadow-abcdef0/quarto/page.html']
    .map((url, i) => ({ id: `shape:${i}`, props: { url: `${url}?_tldaShape=shape:${i}` } }))
  for (const shape of shapes) {
    const path = shape.props.url.split('?')[0]
    assert.equal(helpers.findNavigateTargetShape(shapes, 'page.html', 'shape:0', path), shape)
  }
  assert.equal(helpers.findNavigateTargetShape(shapes, 'page.html', 'shape:0', '/docs/three/page.html'), null)
})

test('anchorless static and workspace document hovers use the shared top-of-document preview', async () => {
  const ui = harness()
  try {
    for (const path of ['/docs/course/page.html', '/docs/course/app/page.html', '/docs/course/history/shadow-abcdef0/quarto/page.html']) {
      await ui.hover({ targetPath: path, anchor: null })
      assert.equal(ui.calls.previews.at(-1), path)
      assert.deepEqual(documentPreviewTarget(path, 'https://app.example.test/').place, { kind: 'slide', slideId: '' })
    }
    await ui.hover({ targetPath: '/?project=course', anchor: null })
    assert.equal(ui.calls.previews.length, 3)
  } finally { ui.close() }
})

test('source-line links measure the marked block, with camera scale and included-file identity', () => {
  const ui = harness({ body: '<p data-source-line="40" data-source-end-line="45">Own block</p><p data-source-file="shared/note.qmd" data-source-line="42">Included</p>' })
  try {
    for (const [i, el] of [...ui.doc.querySelectorAll('p')].entries()) {
      el.getClientRects = () => [{}]
      el.getBoundingClientRect = () => ({ top: 250 + i * 100 })
    }
    assert.deepEqual(ui.position('L42'), { y: 250 })
    assert.deepEqual(ui.position('L42@shared/note.qmd'), { y: 350 })
    ui.navigate({ anchor: 'L42' })
    assert.deepEqual(ui.calls.centers.at(-1), { x: 410, y: 620 })
    assert.equal(ui.position('L999'), null)
  } finally { ui.close() }
})

test('heading navigation and late source-line resolution retain peek and camera behavior', () => {
  for (const layoutDocview of [false, true]) {
    const ui = harness({ layoutDocview })
    try {
      ui.navigate({ anchor: 'intro' })
      assert.equal(layoutDocview ? ui.calls.docviews.at(-1).yTop : ui.calls.centers.at(-1).y, layoutDocview ? 99 : 469)
      ui.navigate({ anchor: 'L70' })
      const p = ui.doc.createElement('p')
      p.dataset.sourceLine = '70'
      p.getClientRects = () => [{}]
      p.getBoundingClientRect = () => ({ top: 430 })
      ui.doc.body.appendChild(p)
      for (const poll of ui.polls) poll()
      assert.equal(layoutDocview ? ui.calls.docviews.at(-1).yTop : ui.calls.centers.at(-1).y, layoutDocview ? 430 : 800)
    } finally { ui.close() }
  }
})

test('slide frame and source-line links address the slide and fragment exactly once', () => {
  const ui = harness({ body: '<div class="reveal"><div class="slides"><section id="intro"><p class="fragment" data-fragment-index="2" data-source-line="50">Beat</p></section></div></div>' })
  try {
    ui.frame.contentWindow.Reveal = { isReady: () => true, getIndices: () => ({ h: 4, v: 1 }) }
    for (const [anchor, step] of [['intro:frame-3', 2], ['L50', 3], ['intro:frame-1', 0]]) {
      const before = ui.calls.decks.length
      ui.navigate({ anchor })
      assert.deepEqual(ui.calls.decks.at(-1), { shapeId: ui.target.id, indexh: 4, indexv: 1, step })
      for (const poll of ui.polls) poll()
      assert.equal(ui.calls.decks.length, before + 1, 'geometry convergence must not rewind fragments')
    }
  } finally { ui.close() }
})

test('newly opened deck targets use deck mode and retain the requested place after creation', async () => {
  const ui = harness()
  try {
    for (const anchor of ['intro:frame-3', 'L50']) {
      const targetPath = '/docs/other/history/shadow-abcdef0/quarto/slides.html'
      ui.navigate({ targetPath, targetFile: 'slides.html', anchor })
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(ui.calls.resolved.at(-1), { path: targetPath, place: parseDocPlaceFragment(anchor) })
      assert.equal(ui.calls.created.at(-1).at(-1), `${targetPath}?_tldaDeck=1&view=scroll`)
      assert.equal(ui.calls.renavigated.at(-1).anchor, anchor)
      assert.equal(ui.calls.renavigated.at(-1).__tldaOpened, true)
    }
  } finally { ui.close() }
})

test('a horizontal deck link centers the addressed slide rather than the whole strip', () => {
  const ui = harness({ body: '<div class="scroll-page"><section id="second" data-index-h="1"><p data-source-line="80">Target</p></section></div>' })
  const previousWindow = globalThis.window
  globalThis.window = { __tldraw_editor__: ui.editor }
  try {
    const page = ui.doc.querySelector('.scroll-page')
    page.getClientRects = () => [{}]
    page.getBoundingClientRect = () => ({ left: 1200, top: 60, width: 800, height: 450 })
    ui.navigate({ anchor: 'second:frame-2' })
    assert.deepEqual(ui.calls.centers.at(-1), { x: 1610, y: 430 })
    assert.deepEqual(ui.calls.decks.at(-1), { shapeId: ui.target.id, indexh: 1, indexv: 0, step: 1 })
  } finally { globalThis.window = previousWindow; ui.close() }
})

test('html doc-link hover, click, and mouseout route through managed annotation viewer surface', () => {
  const ui = harness({ layoutDocview: true })
  try {
    const payload = {
      text: 'Theorem 2.1',
      refLabel: 'thm:main',
      refLine: 88,
      rect: { offsetTop: 300, offsetLeft: 40, width: 120, height: 18, left: 40, top: 300, right: 160, bottom: 318 },
      docSize: { width: 800, height: 1200 },
    }
    ui.docLink({ type: 'tlda-doc-link-hover', eyeTrigger: 'click', ...payload })
    assert.equal(ui.calls.viewerRequests.length, 0, 'hover waits for hover-intent timer')
    ui.flushTimers()
    assert.equal(ui.calls.viewerRequests.length, 1)
    assert.equal(ui.calls.viewerRequests[0].label, 'Theorem 2.1')
    assert.deepEqual(ui.calls.viewerRequests[0].owner, { userId: 'fleet:skip', deviceId: 'dev-test' })
    assert.deepEqual(ui.calls.viewerRequests[0].shapeIds, ['shape:target'])
    assert.equal(ui.calls.legacyEvents.length, 0, 'must not emit unwired legacy annotation-viewer-* CustomEvents')

    ui.docLink({ type: 'tlda-doc-link-out' })
    ui.flushTimers()
    assert.equal(ui.calls.viewerHides, 1)

    ui.docLink({ type: 'tlda-doc-link-click', ...payload })
    assert.equal(ui.calls.viewerRequests.length, 2)
    assert.equal(ui.calls.docviews.at(-1).label, 'thm:main')
    assert.equal(ui.calls.docviews.at(-1).title, 'Theorem 2.1')
    assert.equal(ui.calls.legacyEvents.length, 0)
  } finally { ui.close() }
})

test('a rendered page link previews only from the eye trigger the reader chose', async () => {
  const ui = harness()
  const payload = {
    text: 'Theorem 2.1', refLabel: 'thm:main', refLine: 88,
    rect: { offsetTop: 300, offsetLeft: 40, width: 120, height: 18, left: 40, top: 300, right: 160, bottom: 318 },
    docSize: { width: 800, height: 1200 },
  }
  const path = '/docs/course/page.html'
  try {
    for (const [mode, trigger, opens] of [
      ['click', undefined, false], ['click', 'hover', false], ['click', 'click', true],
      ['hover', undefined, false], ['hover', 'hover', true], ['hover', 'click', true],
    ]) {
      linkPreviewSetting = mode
      const previews = ui.calls.previews.length
      await ui.hover({ targetPath: path, anchor: null, eyeTrigger: trigger })
      assert.equal(ui.calls.previews.length - previews, opens ? 1 : 0, `page link, ${mode} mode, ${trigger ?? 'the words'}`)
      const requests = ui.calls.viewerRequests.length
      ui.docLink({ type: 'tlda-doc-link-hover', eyeTrigger: trigger, ...payload })
      ui.flushTimers()
      assert.equal(ui.calls.viewerRequests.length - requests, opens ? 1 : 0, `doc-link, ${mode} mode, ${trigger ?? 'the words'}`)
    }
  } finally { linkPreviewSetting = 'click'; ui.close() }
})

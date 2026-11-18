import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import { autoDereferenceChatHtml } from '../src/fleet/reference-preview.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { parseDocPlace } from '../shared/doc-place.mjs'
import * as canonical from '../shared/canonical-references.mjs'
import { fleetSearchResultAgentChatFilter } from '../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from '../src/shapes/fleet-pill-drop-filter.ts'

const read = name => readFileSync(new URL(`../src/shapes/${name}`, import.meta.url), 'utf8')
const chatSource = read('FleetChatShape.tsx')
const compile = source => ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
} }).outputText

// Execute production handlers with canvas/transport boundaries replaced. These
// regression checks are not a substitute for the deployed browser exercise.
function functionSource(file, name, marker = '') {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const matches = []
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.getText(ast).includes(marker)) matches.push(node.getText(ast))
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(matches.length, 1, `${name}: unique production function`)
  return matches[0].replace(/^export /, '')
}

function evaluateFunction(file, name, globals, marker) {
  const out = {}
  runInNewContext(compile(`${functionSource(file, name, marker)}\nexports.run = ${name}`), { exports: out, ...globals })
  return out.run
}

function setup(html = '') {
  const dom = new JSDOM(`<main>${html}</main>`, { url: 'https://app.example.test/?project=course' })
  const opened = []
  const markdownPanels = []
  const requests = []
  const agents = [{ id: 'fleet:writer', friendly_name: 'writer' }, { id: 'fleet:reader', friendly_name: 'reader', human: true }]
  const globals = { window: dom.window, URL, Error, fetch: async url => {
    requests.push(url)
    if (url.endsWith('/parts')) return { ok: true, json: async () => ({ ok: true, outputFile: 'notes/proposal.html' }) }
    return { ok: true, json: async () => ({ event: { id: 10000001, type: 'chat', from: 'fleet:writer' } }) }
  } }
  const docPlaceCard = evaluateFunction('InlineDocShape.tsx', 'docPlaceCard', {
    isRenderedPageUrl: url => url.startsWith('/docs/'),
    parseDocPlace,
  })
  const imports = {
    '../logger': { log: { error() {} } },
    './FleetPillShape': { createMarkdownDocviewFromContent: async (...args) => markdownPanels.push(args), MARKDOWN_DOCVIEW_W: 650, MARKDOWN_DOCVIEW_H: 450 },
    '../wm/editor-host-bridge': { getHudEditor: () => null },
    '../wm/fleet-hud-layer': { FLEET_HUD_VIEWPORT_ID: 'wm:fleet-hud' },
    './document-download.mjs': { documentSourceFile: async () => ({ owner: 'course', file: 'chapter.qmd' }) },
    '../fleet/fleet-data.mjs': { getAgents: () => agents, fleetEphemeral: async (operation, args) => {
      requests.push({ operation, ...args })
      if (operation === 'task-by-id') return { task: { id: args.task_id, agent: 'fleet:writer' } }
      return { events: [{ id: 102, type: 'delegate', from: 'fleet:reader' }, { id: 101, type: 'delegate', from: 'fleet:reader' }] }
    } },
    '../wm/annotation-viewer-surface': {},
    '../wm/viewport-coordinates': { clientPointToPage: (_editor, point) => point },
    '../openProjectName': { openProjectName: project => project },
    '../../shared/markdown-title.mjs': {},
    '../../shared/doc-place.mjs': { parseDocPlace },
    './InlineDocShape': { docPlaceCard, createDocCardBeside: (...args) => opened.push(args), createDocCard: (editor, point, card) => opened.push([editor, point, null, card]) },
    './MiniChatShape': { createMiniChat: async (...args) => { opened.push(args); return 'shape:card' } },
    '../../shared/canonical-references.mjs': canonical,
    '../../shared/filter-semantics.mjs': { fleetSearchResultAgentChatFilter },
    './fleet-pill-drop-filter': { fleetFilterForPillDrop },
  }
  const api = {}
  runInNewContext(compile(read('fleet-chat-markdown-open.ts')), { exports: api, ...globals, require: name => {
    assert.ok(name in imports, name)
    return imports[name]
  } })
  return { dom, globals, imports, api, opened, markdownPanels, requests, target: dom.window.document.querySelector('main').firstElementChild }
}

const settled = () => new Promise(resolve => setImmediate(resolve))

function searchMarkdownHarness(html) {
  const h = setup(html)
  const errors = []
  const source = read('FleetSearchShape.tsx')
  const ast = ts.createSourceFile('FleetSearchShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let callback, wired = false
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleResultClick') callback = node.initializer
    if (ts.isJsxAttribute(node) && node.name.text === 'onClick'
      && node.initializer?.expression?.getText(ast) === 'handleResultClick') wired = true
    ts.forEachChild(node, visit)
  }
  visit(ast)
  // With the old host there is no listener: dispatch still exercises the
  // anchor, but its default raw-file navigation remains uncancelled.
  if (wired && callback) {
    const out = {}
    runInNewContext(compile(`exports.run = ${callback.getText(ast)}`), {
      exports: out,
      useCallback: fn => fn,
      openMarkdownChipFromTarget: h.api.openMarkdownChipFromTarget,
      openChatMarkdownColumn: h.api.openChatMarkdownColumn,
      editor: {}, shape: { id: 'shape:search' },
      containerRef: { current: h.dom.window.document.querySelector('main') },
      docCtx: { projectName: 'selected-project' },
      addToast: error => errors.push(error),
    })
    h.dom.window.document.querySelector('main').addEventListener('click', out.run)
  }
  return { ...h, errors, click(extra = {}) {
    const event = new h.dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...extra })
    h.target.querySelector('em')?.dispatchEvent(event) ?? h.target.dispatchEvent(event)
    return event
  } }
}

test('Search Markdown chips open once in the existing panel and cancel raw-file navigation', async () => {
  const h = searchMarkdownHarness('<a class="ref-chip ref-chip-doc" data-path="/author/proposal.md" data-url="/api/file?path=uploads/proposal.md" href="/api/file?path=uploads/proposal.md"><em>proposal</em></a>')
  assert.equal(h.click().defaultPrevented, true)
  assert.equal(h.click().defaultPrevented, true, 'a repeated click is consumed while the same file opens')
  await settled()
  assert.equal(h.markdownPanels.length, 1)
  assert.equal(h.opened.length, 0, 'no additional viewer type is created')
  assert.ok(h.requests.includes('/api/projects/selected-project/parts'), 'the open ProjectContext wins over the URL project')
  assert.equal(new URL(h.markdownPanels[0][5], 'https://app.example.test').pathname, '/docs/selected-project/notes/proposal.html')
  assert.equal(h.errors.length, 0)
  h.dom.window.close()
})

test('Search preserves modified links and reports a failed Markdown open visibly', async () => {
  const h = searchMarkdownHarness('<a class="ref-chip ref-chip-doc" data-path="/author/proposal.md" data-url="/api/file?path=uploads/proposal.md" href="/api/file?path=uploads/proposal.md"><em>proposal</em></a>')
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    assert.equal(h.click(extra).defaultPrevented, false)
  }
  await settled()
  assert.equal(h.requests.length, 0)
  assert.equal(h.markdownPanels.length, 0)
  // Exercise the production host's error callback after source resolution.
  h.imports['./FleetPillShape'].createMarkdownDocviewFromContent = async () => { throw new Error('panel refused') }
  assert.equal(h.click().defaultPrevented, true)
  await settled()
  assert.equal(h.markdownPanels.length, 0)
  assert.ok(h.errors.some(error => error.severity === 'error' && error.title))
  h.dom.window.close()
})

function pointerHarness(html) {
  const state = setup(html)
  const claimed = []
  const globals = {
    ...state.globals, CHAT_DOC_LINK_SELECTOR: state.api.CHAT_DOC_LINK_SELECTOR, chatPlaceLink: state.api.chatPlaceLink, chatRecordReference: state.api.chatRecordReference,
    logEl: state.dom.window.document.querySelector('main'),
    editor: { getCurrentToolId: () => 'select', markEventAsHandled() {} },
    isSelectedRef: { current: false }, agentNamesRef: { current: {} }, agentExactNamesRef: { current: {} },
    liveEvents: [], isTouchLikePointer: () => false,
    ctxRef: { current: {} }, getFleetAgentNickColor: () => '#888',
    claimDrag: drag => claimed.push(drag),
  }
  const down = evaluateFunction('FleetChatShape.tsx', 'onPointerDown', globals, 'const isDraggable')
  return { ...state, claimed, down: (button, extra = {}) => down({ target: state.target, button, clientX: 5, clientY: 6, pointerId: 1, ...extra }) }
}

test('only primary presses claim agent and reference drags; modified links remain native', () => {
  for (const html of [
    '<span class="agent-nick" data-agent-id="fleet:writer">writer</span>',
    autoDereferenceChatHtml('<p>chat#10000001</p>').slice(3, -4),
    '<a class="chat-link" data-doc-url="/docs/course/page.html" data-line="420" href="/docs/course/page.html#L420">place</a>',
  ]) {
    const h = pointerHarness(html)
    h.down(2)
    h.down(1)
    assert.equal(h.claimed.length, 0)
    if (h.target.tagName === 'A') {
      h.down(0, { ctrlKey: true })
      h.down(0, { metaKey: true })
      assert.equal(h.claimed.length, 0)
    }
    h.down(0)
    assert.equal(h.claimed.length, 1, 'positive control: primary press claims the same element')
  }
})

test('rendered message and task references carry their own identity through drag', () => {
  for (const [text, type] of [['chat#10000001', 'msg'], ['#10000001', 'msg'], ['fleet:abcd-mw123456', 'task']]) {
    const h = pointerHarness(autoDereferenceChatHtml(text))
    h.down(0)
    assert.equal(h.claimed[0].pillType, type)
    assert.equal(h.claimed[0].value, text)
    assert.equal(h.claimed[0].content, text)
  }
})

test('current, historical and included-file place links click and drag to the same card', async () => {
  for (const href of [
    '/docs/course/decks/lecture.html#L420',
    '/docs/course/history/shadow-abcdef1/quarto/chapter.html#L420',
    '/docs/course/chapter.html#L420-L440@shared/example.qmd',
  ]) {
    const h = pointerHarness(`<a class="chat-link" data-doc-url="${href.split('#')[0]}" data-line="420" href="${href}"><em>this place</em></a>`)
    h.down(0)
    const place = h.api.chatPlaceLink(h.target.firstElementChild)
    assert.equal(h.claimed[0].value, `tlda:${place.placeHref}`)
    assert.equal(place.card.url, href.split('#')[0])
    assert.equal(place.card.line, 420)
    if (href.includes('@')) assert.equal(place.card.file, 'shared/example.qmd')
    const editor = { markHistoryStoppingPoint() {} }
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true)
    await settled()
    assert.deepEqual(h.opened[0][3], place.card)
    assert.equal(h.target.getAttribute('href'), href, 'native link destination stays intact')
  }
})

test('slide and fragment links retain their exact place through click and drag', async () => {
  for (const href of ['/docs/course/deck.html#their-peers', '/docs/course/deck.html#their-peers:frame-2', '/docs/course/history/shadow-abcdef1/quarto/deck.html#their-peers:frame-2']) {
    const h = pointerHarness(`<a class="chat-link" data-doc-url="${href.split('#')[0]}" data-slide="their-peers" href="${href}">Peers</a>`)
    h.down(0)
    const place = h.api.chatPlaceLink(h.target)
    assert.equal(h.claimed[0].value, `tlda:${href}`)
    assert.equal(place.card.url, href)
    assert.equal(h.api.openChatPlaceLink({ markHistoryStoppingPoint() {} }, h.target), true)
    await settled()
    assert.equal(h.opened[0][3].url, href)
  }
})

test('external and project links are not document cards', () => {
  for (const html of [
    '<a class="chat-link" data-doc-url="/docs/course/chapter.html" data-line="420" href="https://elsewhere.example/docs/course/chapter.html#L420">link</a>',
    '<a class="chat-link" href="/?project=course">link</a>',
  ]) {
    const h = setup(html)
    assert.equal(h.api.chatPlaceLink(h.target), null)
  }
})

test('a non-Markdown document link opens its rendered page as a card, at its place or its top', async () => {
  for (const [route, page, card] of [
    ['/docs/course/app/chapters/chapter.html', '/docs/course/chapters/chapter.html', { url: '/docs/course/chapters/chapter.html' }],
    ['/docs/other/app/chapters/chapter.html#L420', '/docs/other/chapters/chapter.html', { url: '/docs/other/chapters/chapter.html', line: 420 }],
    ['/docs/course/app/chapters/chapter.html#warm-up', '/docs/course/chapters/chapter.html', { url: '/docs/course/chapters/chapter.html#warm-up' }],
    ['/docs/course/chapters/chapter.html', '/docs/course/chapters/chapter.html', { url: '/docs/course/chapters/chapter.html' }],
  ]) {
    const h = pointerHarness(`<a class="chat-link" target="_blank" data-doc-url="${page}" href="${route}">the chapter</a>`)
    h.down(0)
    assert.equal(h.claimed.length, 1, `${route}: a primary press claims the link`)
    assert.equal(h.api.openChatPlaceLink({ markHistoryStoppingPoint() {} }, h.target), true)
    await settled()
    assert.deepEqual({ ...h.opened[0][3] }, { ...card, title: 'the chapter' })
    assert.equal(h.target.getAttribute('href'), route, 'a modified click still opens the workspace')
    h.down(0, { metaKey: true })
    assert.equal(h.claimed.length, 1, 'a modified press stays the browser\'s')
  }
})

test('Markdown links from either project and source chips all open the native Markdown panel', async () => {
  for (const owner of ['course', 'other']) {
    const href = `/docs/${owner}/app/notes/proposal.html#whole-proposal`
    const h = setup(`<a class="chat-link" data-doc-url="/docs/${owner}/notes/proposal.html" href="${href}">proposal</a>`)
    h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner, file: 'notes/proposal.md' })
    const editor = { markHistoryStoppingPoint() {} }
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true)
    assert.equal(h.api.openChatPlaceLink(editor, h.target), true, 'a repeated click is consumed while opening')
    await settled()
    assert.equal(h.opened.length, 0, 'no inline document card is created')
    assert.equal(h.markdownPanels.length, 1)
    assert.equal(h.markdownPanels[0][5], `/docs/${owner}/notes/proposal.html`)
    assert.deepEqual({ ...h.markdownPanels[0][6] }, { kind: 'slide', slideId: 'whole-proposal' })
    assert.equal(h.markdownPanels[0][4].sharedDocPath, 'notes/proposal.md')
    assert.equal(h.requests.length, 0, 'a rendered link does not attach or synchronize another source')
    await h.api.openChatDocument(editor, { x: 5, y: 6 }, `/docs/${owner}/notes/proposal.html#L12`, 'proposal')
    assert.equal(h.markdownPanels.length, 2, 'the drag action uses the same panel')
    assert.deepEqual({ ...h.markdownPanels[1][6] }, { kind: 'line', line: 12 })
  }
  const h = setup()
  for (const sourcePath of ['notes/proposal.md', '/author/checkout/notes/proposal.md']) {
    await h.api.openLiveMarkdownViewer({ mainEditor: {}, clientPoint: { x: 5, y: 6 }, title: 'proposal', sourcePath,
      sourceUrl: '/api/file?path=uploads/proposal.md', projectName: 'course', logPrefix: 'test' })
  }
  assert.equal(h.markdownPanels.length, 2, 'relative and sender-local chips open the same native panel')
  assert.equal(h.opened.length, 0)
})

test('clicked Markdown links and uploaded files fit the screen in the panel viewport, while non-Markdown cards use the document viewport', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/app/proposal.html#whole-proposal">proposal</a>')
  h.dom.window.innerWidth = 1200
  h.dom.window.innerHeight = 836
  h.imports['../wm/editor-host-bridge'].getHudEditor = () => ({})
  h.imports['../wm/viewport-coordinates'].clientPointToPage = (_editor, point, viewport) => viewport === 'wm:fleet-hud'
    ? { x: point.x - 57467, y: point.y + 59588 }
    : { x: point.x / 2 - 100, y: point.y / 2 - 500 }
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'proposal.md' })
  const rect = { left: 267, right: 1027, top: 700, bottom: 717, width: 760, height: 17 }
  h.target.getBoundingClientRect = () => rect
  const editor = { markHistoryStoppingPoint() {} }
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.deepEqual({ ...h.markdownPanels[0][1] }, { x: 542 - 57467, y: 378 + 59588 })
  await h.api.openChatMarkdownColumn({ editor, sourceShapeId: 'shape:chat', title: 'uploaded', sourceEl: h.target,
    sourcePath: '/author/proposal.md', sourceUrl: '/api/file?path=uploads/proposal.md', projectName: 'course', logPrefix: 'test' })
  assert.deepEqual({ ...h.markdownPanels[1][1] }, { x: 542 - 57467, y: 378 + 59588 })
  await h.api.openChatDocument(editor, { x: 1043, y: 700 }, '/docs/course/proposal.html', 'dropped')
  assert.deepEqual({ ...h.markdownPanels[2][1] }, { x: 1043 - 57467, y: 700 + 59588 }, 'a drop keeps its exact pointer position in the destination frame')
  h.imports['../wm/editor-host-bridge'].getHudEditor = () => null
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.deepEqual({ ...h.markdownPanels[3][1] }, { x: 542 / 2 - 100, y: 378 / 2 - 500 }, 'without a HUD, the panel uses the document viewport')
  h.imports['./document-download.mjs'].documentSourceFile = async () => ({ owner: 'course', file: 'chapter.qmd' })
  h.api.openChatPlaceLink(editor, h.target)
  await settled()
  assert.deepEqual({ ...h.opened[0][1] }, { x: 1043 / 2 - 100, y: 700 / 2 - 500 }, 'ordinary cards retain the document camera and placement')
})

test('dropping a Markdown chip opens the same native panel, carrying its uploaded source through resolution', async () => {
  const panels = [], resolutions = []
  const open = evaluateFunction('FleetPillShape.tsx', 'createMarkdownDocviewShapeFromPill', {
    reportArtifactNameCandidate: (_url, path) => path,
    openProjectName: () => 'course',
    resolveLiveMarkdown: async (...args) => { resolutions.push(args); return { ok: true, outputFile: 'notes/proposal.html' } },
    createMarkdownDocviewFromContent: async (...args) => panels.push(args),
    markdownBasenameFallback: () => 'proposal',
    CHIP_OPEN_FAILED: 'failed',
    createDocCard: () => assert.fail('Markdown drops must not open an inline card'),
  })
  const pill = { props: { value: 'file:/author/proposal.md' }, meta: { fileUrl: '/api/file?path=uploads/proposal.md' } }
  assert.equal(await open('editor', { x: 10, y: 20 }, pill), true)
  assert.deepEqual([...resolutions[0]], ['course', '/author/proposal.md', 'proposal.md', '/api/file?path=uploads/proposal.md'])
  assert.equal(panels.length, 1)
  assert.equal(panels[0][5], '/docs/course/notes/proposal.html')
})

test('hover starts the existing source lookup; clicking consumes it and leaving discards it', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/app/proposal.html">proposal</a>')
  let reads = 0, finishRead
  h.imports['./document-download.mjs'].documentSourceFile = () => {
    reads++
    return new Promise(resolve => { finishRead = resolve })
  }
  h.api.prefetchChatDocument(h.target)
  h.api.prefetchChatDocument(h.target)
  assert.equal(reads, 1, 'pointer movement within the same link does not duplicate the read')
  h.api.openChatPlaceLink({ markHistoryStoppingPoint() {} }, h.target)
  assert.equal(reads, 1, 'the click shares the pending hover lookup')
  assert.equal(h.markdownPanels.length, 0)
  finishRead({ owner: 'course', file: 'proposal.md' })
  await settled()
  assert.equal(h.markdownPanels.length, 1)
  h.api.prefetchChatDocument(h.target)
  h.api.forgetPrefetchedChatDocument(h.target)
  h.api.prefetchChatDocument(h.target)
  assert.equal(reads, 3, 'a new hover reads current source metadata, not an old cached result')
})

test('a failed hover lookup is reported on click without opening a misleading card', async () => {
  const h = setup('<a class="chat-link" data-doc-url="/docs/course/proposal.html" href="/docs/course/proposal.html">proposal</a>')
  h.imports['./document-download.mjs'].documentSourceFile = async () => { throw new Error('Source metadata answered HTTP 503') }
  h.api.prefetchChatDocument(h.target)
  await settled()
  const errors = []
  h.api.openChatPlaceLink({ markHistoryStoppingPoint() {} }, h.target, null, error => errors.push(error))
  await settled()
  assert.deepEqual(errors, ['Could not open proposal: Source metadata answered HTTP 503'])
  assert.equal(h.opened.length, 0)
  assert.equal(h.markdownPanels.length, 0)
  assert.equal(h.target.hasAttribute('aria-busy'), false)
})

test('the native Markdown panel waits for its document load before focusing, even with an existing iframe', async () => {
  const dom = new JSDOM('<h2 id="whole-proposal">The whole proposal</h2>', { url: 'https://app.example.test/' })
  const element = dom.window.document.querySelector('h2')
  let parentLaidOut = false
  element.getBoundingClientRect = () => ({ top: parentLaidOut ? 400 : 0 })
  const panels = [], updates = []
  let finishLoad
  const loaded = new Promise(resolve => { finishLoad = resolve })
  const open = evaluateFunction('FleetPillShape.tsx', 'createMarkdownDocviewFromContent', {
    window: dom.window, URL,
    createTemporaryMarkdownColumn: async () => ({ shapeId: 'shape:page', url: '/docs/course/notes/proposal.html' }),
    createFleetShape: async (...args) => { panels.push(args); return 'shape:panel' },
    MARKDOWN_DOCVIEW_W: 650, MARKDOWN_DOCVIEW_H: 450,
    htmlIframeElements: new Map([['shape:page', { contentDocument: dom.window.document, contentWindow: { innerWidth: 800, scrollY: 0 },
      getBoundingClientRect: () => { parentLaidOut = true; return { width: 650, height: 450 } },
    }]]),
    appendToken: url => url,
    whenHtmlIframeLoaded: (_id, url) => {
      assert.equal(url, 'https://app.example.test/docs/course/notes/proposal.html?_tldaShape=shape:page')
      return { loaded, dispose() {} }
    },
    placeElement: (doc, place) => doc.getElementById(place.slideId),
  })
  const opening = open({ getShape: () => ({ props: { w: 800 } }), updateShape: update => updates.push(update) },
    { x: 10, y: 20 }, 'proposal', '', {}, '/docs/course/notes/proposal.html', { kind: 'slide', slideId: 'whole-proposal' })
  await settled()
  assert.equal(updates.length, 0, 'an existing iframe is not evidence that this document finished loading')
  finishLoad(true)
  await opening
  assert.equal(panels.length, 1)
  assert.equal(panels[0][1], 'fleet-docview')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].id, 'shape:panel')
  assert.equal(updates[0].props.yTop, 376)
  assert.equal(updates[0].props.useFullBounds, false)
})

test('a shared file that is not Markdown opens as a document card on its uploaded bytes', () => {
  for (const [path, icon] of [['report.pdf', '📕'], ['decks/deck.qmd', '📎'], ['plot.html', '📎'], ['data.csv', '📎']]) {
    const url = `/api/file?path=${encodeURIComponent(`/uploads/${path}`)}`
    const h = setup(`<a class="ref-chip ref-chip-doc" href="${url}" data-path="${path}" data-url="${url}"><span class="ref-chip-doc-icon">${icon}</span>${path.split('/').pop()}</a>`)
    assert.equal(h.api.openChatFileCard({ markHistoryStoppingPoint() {} }, h.target), true, path)
    assert.deepEqual({ ...h.opened[0][3] }, { url, title: `${icon}${path.split('/').pop()}` })
  }
  for (const html of [
    '<a class="ref-chip ref-chip-doc" data-path="notes.md" data-url="/api/file?path=%2Fuploads%2Fnotes.md">notes.md</a>',
    '<a class="ref-chip ref-chip-doc" data-path="x.pdf" data-url="https://elsewhere.example/x.pdf">x.pdf</a>',
    '<span class="ref-chip ref-chip-doc src-chip" data-path="x.qmd" data-url="/api/file?path=x.qmd">x.qmd</span>',
  ]) {
    const h = setup(html)
    assert.equal(h.api.openChatFileCard({ markHistoryStoppingPoint() {} }, h.target), false, html)
    assert.equal(h.opened.length, 0)
  }
})

test('message clicks resolve the exact event; task clicks resolve the original delegation', async () => {
  const h = setup()
  await h.api.openChatRecordReference('editor', { x: 12, y: 13 }, 'chat#10000001')
  assert.equal(h.requests[0], '/api/events/chat/10000001')
  assert.equal(h.opened[0][3], '10000001')
  await h.api.openChatRecordReference('editor', { x: 12, y: 13 }, 'fleet:abcd-mw123456')
  assert.equal(h.opened[1][3], '101', 'opens original delegation, not a later transfer')
  assert.equal(h.opened[1][2][0][0][1], 'writer', 'uses the task assignee conversation')
})

test('unavailable records do not create misleading empty conversations', async () => {
  const h = setup()
  await assert.rejects(h.api.openChatRecordReference('editor', { x: 0, y: 0 }, 'chat#10000002'), /message unavailable/)
  assert.equal(h.opened.length, 0)
})

function dropHarness(value, pillType, onComposer) {
  const inserts = [], opened = []
  const pill = { id: 'shape:pill', type: 'fleet-pill', props: { pillType, value, displayName: value }, meta: {} }
  const chat = { id: 'shape:chat', type: 'fleet-chat' }
  const editor = {
    getShape: () => pill, markHistoryStoppingPoint() {},
    getCurrentPageShapes: () => onComposer ? [chat] : [],
    getShapePageBounds: () => ({ x: 0, y: 0, w: 400, h: 600 }),
    screenToPage: point => point,
  }
  const globals = {
    window: {}, isFleetPillRecord: shape => shape === pill,
    filterDropPreview: {}, FLEET_TYPES: new Set(['fleet-chat']),
    fleetShapesUnderPointer: () => onComposer ? [{ shape: chat }] : [],
    ...canonical, chipContentStore: new Map(),
    chatInsertBus: { dispatchEvent: event => inserts.push(event.detail.text) },
    CustomEvent: class { constructor(_, options) { this.detail = options.detail } },
    pagePointToClient: (_, point) => point,
    openChatRecordReference: async (...args) => opened.push(args),
  }
  const drop = evaluateFunction('FleetPillShape.tsx', 'dropPillOnTarget', globals)
  return { inserts, opened, run: () => drop(editor, pill.id, value, { x: 10, y: 590 }, { viewportId: 'hud' }, value) }
}

test('composer drops insert canonical refs; canvas drops open records rather than file columns', async () => {
  for (const [value, type] of [['chat#10000001', 'msg'], ['#10000001', 'msg'], ['fleet:abcd-mw123456', 'task']]) {
    const composer = dropHarness(value, type, true)
    await composer.run()
    assert.deepEqual(composer.inserts, [value])
    const canvas = dropHarness(value, type, false)
    await canvas.run()
    assert.equal(canvas.opened[0][2], value)
  }
  const place = dropHarness('tlda:/docs/course/chapter.html#L420', 'doc', true)
  await place.run()
  assert.deepEqual(place.inserts, ['/docs/course/chapter.html#L420'])
})

test('claimed taps open records and places; a completed drag suppresses the subsequent browser click', () => {
  const body = functionSource('FleetChatShape.tsx', 'onPointerUp', 'const drag = dragRef.current')
  assert.match(body, /openRecordFromTarget\(downTargetEl\)/)
  assert.match(body, /openChatPlaceLink\(editor, downTargetEl/)
  assert.match(body, /openChatFileCard\(editor, downTargetEl/, 'a tapped non-Markdown file opens its card')
  assert.ok(body.indexOf('suppressNativeChipClickUntilRef.current =') < body.indexOf('if (!drag.started)'), 'both tap and drag consume a synthesized click')
  const click = chatSource.slice(chatSource.indexOf('const onClick = (e: Event) => {'), chatSource.indexOf("el.addEventListener('pointerdown', onPointerDown)"))
  assert.ok(click.includes('closest?.(CHAT_DOC_LINK_SELECTOR)'), 'document links are recognized by the shared selector')
  assert.ok(click.indexOf('closest?.(CHAT_DOC_LINK_SELECTOR)') < click.indexOf('suppressNativeChipClickUntilRef.current'), 'cancel navigation even when suppressing a click')
})

test('a mini chat reads its old home record on remount without changing the subscription paging boundary', async () => {
  for (let mount = 0; mount < 2; mount++) {
    const reads = [], received = [], errors = []
    const hook = evaluateFunction('FleetChatShape.tsx', 'useReferencedChatMessage', {
      AbortController,
      useToasts: () => ({ addToast: error => errors.push(error) }),
      useEffect: fn => fn(), useState: () => [[], event => received.push(event)],
      convertChatEvent,
      receiveFilterEvents: () => assert.fail('an isolated record is not a page of subscription history'),
      fetch: async url => {
        reads.push(url)
        return { ok: true, json: async () => ({ event: { id: 10000001, type: 'chat', text: 'referenced message' }, amendments: [{ id: 10000002, type: 'amend', text: 'V2', metadata: { amends: 10000001 } }, { id: 10000003, type: 'amend', text: 'V3', metadata: { amends: 10000001 } }] }) }
      },
    })
    hook('10000001')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(reads, ['/api/events/by-id/10000001?versions=1'])
    assert.equal(received.length, 1)
    assert.equal(received[0][0].text, 'referenced message')
    assert.equal(received[0][0]._dbId, 10000001)
    assert.deepEqual(Array.from(received[0], e => e._dbId), [10000001, 10000002, 10000003])
    assert.deepEqual(errors, [])
  }
})


test('mini reference hydration merges outside paging, preferring live IDs and retaining a newer live amendment', () => {
  const start = chatSource.indexOf('    if (!homeEvents) return liveEvents')
  const end = chatSource.indexOf('\n  }, [homeEvents, liveEvents])', start)
  const merge = new Function('homeEvents', 'liveEvents', chatSource.slice(start, end))
  const home = [{ _dbId: 1, text: 'V1' }, { _dbId: 2, text: 'V2' }, { _dbId: 3, text: 'V3' }]
  const live = [{ _dbId: 3, text: 'V3 live' }, { _dbId: 4, text: 'V4 live' }]
  const merged = merge(home, live)
  assert.deepEqual(merged.map(e => e._dbId).sort(), [1, 2, 3, 4])
  assert.equal(merged.find(e => e._dbId === 3), live[0])
  assert.deepEqual(live.map(e => e._dbId), [3, 4], 'subscription paging input is untouched')
  assert.equal(merge(null, live), live)
})

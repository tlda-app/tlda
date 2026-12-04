import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { JSDOM } from 'jsdom'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { esc, renderChatLine, chatMessageVersion } from '../src/fleet/chat-render.mjs'
import * as preview from '../src/fleet/reference-preview.mjs'
import * as markdownHover from '../src/shapes/markdown-chip-hover.mjs'
import { parseCanonicalEventRangeReference, parseCanonicalEventReference, parseCanonicalSearchReference } from '../shared/canonical-references.mjs'

const ctx = {
  agentLabel: id => id, getNickClass: () => '', isHumanId: () => false,
  getAgents: () => [], getTasks: () => [], tldaToken: null,
  renderMarkdown: html => html,
}
const original = {
  id: 101, type: 'chat', from: 'fleet:writer', recipients: ['human:reader'],
  text: 'Original passage, later superseded.', timestamp: '2026-10-26T16:51:12.123Z',
  fromName: 'Writer then', metadata: { source: { file: '/draft.md', section: 'intro' } },
}
const amendment = {
  ...original, id: 102, type: 'amend', text: 'Replacement passage.',
  timestamp: '2026-10-28T06:05:54.809Z', metadata: { amends: 101 },
}
const ref = value => parseCanonicalEventReference(value)
const json = value => ({ ok: true, json: async () => value })

test('chat references show current text at original time; explicit amend references retain their own record', async () => {
  const events = [original, amendment].map(e => convertChatEvent({ ...e }))
  for (const row of [original, amendment]) {
    const html = await preview.loadReferencePreview(ref(`${row.type}#${row.id}`), null, events, ctx,
      async () => json({ event: original, amendments: [amendment] }))
    const document = new JSDOM(html).window.document
    assert.equal(document.querySelector('time').dateTime, row.timestamp)
    assert.match(document.querySelector('time').textContent, /2026/)
    assert.equal(document.querySelector('time').textContent, new Date(row.timestamp).toLocaleString([], {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
    }))
    assert.equal(document.querySelector('.message-md-source').content.textContent, amendment.text)
    assert.equal(document.querySelector('.amend-vlabel')?.textContent, row.type === 'chat' ? 'V2' : undefined)
    assert.equal(document.querySelector('.chat-line').dataset.msgId, String(row.id))
  }
  // Ordinary conversation lines deliberately remain compact.
  assert.doesNotMatch(renderChatLine(events[0], ctx), /reference-preview-time/)
})

test('fetched database records use the same converter as loaded messages', async () => {
  const row = { ...original, metadata: JSON.stringify(original.metadata) }
  const fetched = await preview.loadReferencePreview(ref('chat#101'), null, [], ctx, async url => {
    assert.equal(url, '/api/events/chat/101?versions=1')
    return json({ event: row })
  })
  assert.equal(fetched, preview.renderReferencePreview(convertChatEvent({ ...row }), ctx))
  assert.match(fetched, /src-chip/)
  assert.match(fetched, /Writer then/)
})

test('search references retain exact message and session timestamps', async () => {
  for (const source of ['msg', 'session']) {
    const row = source === 'msg' ? original : { ...original, role: 'user', agentId: original.from }
    const html = await preview.loadReferencePreview(null, parseCanonicalSearchReference(`search#${source}:101`), [], ctx,
      async url => {
        assert.equal(url, `/api/search-results/${source}/101${source === 'msg' ? '?versions=1' : ''}`)
        return json({ result: row })
      })
    assert.match(html, /datetime="2026-10-26T16:51:12.123Z"/)
    assert.match(html, /Original passage, later superseded/)
  }
})

test('unreadable, missing, malformed and mismatched references report failure without fabricated content', async () => {
  const failures = [
    async () => ({ ok: false, status: 404 }),
    async () => ({ ok: false, status: 403 }),
    async () => { throw new Error('network unavailable') },
    async () => ({ ok: true, json: async () => { throw new Error('invalid JSON') } }),
    async () => json({}),
    async () => json({ event: amendment }),
  ]
  for (const fetcher of failures) {
    const html = await preview.loadReferencePreview(ref('chat#101'), null, [], ctx, fetcher)
    assert.match(html, /Reference chat#101 unavailable/)
    assert.doesNotMatch(html, /<time|Original passage|Replacement passage/)
  }
  assert.match(preview.renderReferencePreview({ text: '<img src=x onerror=alert(1)>', timestamp: 'bad' }, null),
    /Time unavailable.*&lt;img/)
})

// The production eye module (src/previewEye.ts), with the reader's Link
// previews setting supplied and the DOM's Element.
function loadPreviewEye(window, mode) {
  const code = ts.transpileModule(readFileSync(new URL('../src/previewEye.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const exports = {}
  const require = name => {
    assert.equal(name, './readabilityProfile')
    return { getReadabilityProfile: () => ({ linkPreview: mode.current }) }
  }
  new Function('exports', 'require', 'Element', code)(exports, require, window.Element)
  return exports
}

// Exercise the actual component effect with its real renderer and record
// converter. This is a DOM regression test, not native-app acceptance.
// Previews open from the eye the effect puts before each link; `mode` is the
// reader's Link previews setting.
function mountHover(fetcher, events = [], previewBounds = null, slidePreview = async () => false, { html = '<a class="ref-chip" data-token="chat#101"><span>chat#101</span></a>', roster = [], tasks = [], openedChats = [], mode = 'hover', project = null, viewerRequests = [], shapes = [] } = {}) {
  const source = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('    const logEl = chatLogEl', source.indexOf('const hoverTimerRef'))
  const end = source.indexOf('\n  }, [chatLogEl', start)
  assert.ok(start > 0 && end > start)
  const body = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022 })
  const dependencyList = source.slice(end).match(/^\n  }, (\[[^\n]+\])\)/)?.[1]
  assert.ok(dependencyList, 'Read the production effect dependency list')
  const dom = new JSDOM(`<div id="log"><div class="chat-line" data-msg-id="555">${html}</div></div>`, { url: 'https://app.example.test/?project=course' })
  const { document, Node } = dom.window
  if (previewBounds) {
    const getBounds = dom.window.HTMLElement.prototype.getBoundingClientRect
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      return this.classList.contains('chip-hover-popover') ? previewBounds : getBounds.call(this)
    }
  }
  const chip = document.querySelector('#log .chat-line > :not(.tlda-preview-eye)')
  let hovered = true
  const previewMode = { current: mode }
  const { bindPreviewEyes, eyeOpenDelayMs, insertPreviewEyes } = loadPreviewEye(dom.window, previewMode)
  let timers = []
  const timer = fn => { timers.push(fn); return fn }
  const deps = {
    chatLogEl: document.querySelector('#log'), doc: project ? { projectName: project } : null, document, window: dom.window, Node,
    hoverTimerRef: { current: null }, chipHoverSeqRef: { current: 0 },
    dragCoordinator: { isActive: false }, hasActiveFleetPill: () => false,
    setTimeout: timer, clearTimeout: fn => { timers = timers.filter(t => t !== fn) },
    parseCanonicalEventReference, parseCanonicalSearchReference, liveEvents: events, liveEventsRef: { current: events }, ctxRef: { current: ctx }, w: 500,
    refResolver: null, editor: { getCurrentPageShapes: () => shapes, getShapePageBounds: id => shapes.find(s => s.id === id)?.bounds }, shape: { id: 'shape:hover-test' },
    renderChatLine, convertChatEvent, fetch: fetcher,
    showAnySlidePreview: (...args) => slidePreview(...args), hideSlideUnlessIntoViewer: () => {},
    ...preview,
    loadReferencePreview: (...args) => preview.loadReferencePreview(...args, fetcher),
    loadDocumentLinkPreview: (...args) => preview.loadDocumentLinkPreview(...args, fetcher),
    loadTaskReferencePreview: (...args) => preview.loadTaskReferencePreview(...args, fetcher),
    loadRangeReferencePreview: (...args) => preview.loadRangeReferencePreview(...args, fetcher),
    loadFileReferencePreview: (...args) => preview.loadFileReferencePreview(...args, fetcher),
    loadCommitReferencePreview: (...args) => preview.loadCommitReferencePreview(...args, fetcher),
    loadProjectLinkPreview: (...args) => preview.loadProjectLinkPreview(...args, fetcher),
    parseCanonicalEventRangeReference, esc, renderMarkdownUtil: md => md,
    getAgents: () => roster, getTasks: () => tasks,
    resolveCanvasPlaceHref: () => null,
    prefetchChatDocument: () => {}, forgetPrefetchedChatDocument: () => {},
    openChatWithAgentRef: async ref => { openedChats.push(ref) },
    bindPreviewEyes, eyeOpenDelayMs, insertPreviewEyes, MutationObserver: dom.window.MutationObserver, Element: dom.window.Element,
    markdownChipSource: markdownHover.markdownChipSource,
    // The Markdown viewer branch: the canvas this chat is on, and the viewer
    // requests it makes.
    markdownChipViewerContent: (...args) => markdownHover.markdownChipViewerContent(...args, fetcher),
    dispatchManagedAnnotationViewerRequest: request => viewerRequests.push(request),
    currentManagedSurfaceOwner: () => ({ kind: 'test' }), managedViewportSize: () => ({ w: 1200, h: 800 }),
  }
  const mount = () => new Function(...Object.keys(deps), body)(...Object.values(deps))
  const readDependencies = () => new Function(...Object.keys(deps), `return ${dependencyList}`)(...Object.values(deps))
  let dependencies = readDependencies()
  let cleanup = mount()
  // The eye before the chip; the agent-name case has none.
  const eye = chip.previousElementSibling?.classList.contains('tlda-preview-eye') ? chip.previousElementSibling : null
  const hoverTarget = eye || chip
  const matches = hoverTarget.matches.bind(hoverTarget)
  hoverTarget.matches = selector => selector === ':hover' ? hovered : matches(selector)
  const fire = (type, relatedTarget = null, target = hoverTarget) => target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget }))
  return {
    document, chip, eye, previewMode, cleanup: () => cleanup(), fire,
    updateEvents(next) {
      deps.liveEvents = next
      deps.liveEventsRef.current = next
      const nextDependencies = readDependencies()
      if (nextDependencies.some((value, i) => !Object.is(value, dependencies[i]))) {
        cleanup()
        cleanup = mount()
      }
      dependencies = nextDependencies
    },
    leave() { hovered = false; fire('mouseout') },
    enter() { hovered = true; fire('mouseover') },
    async tick() { const pending = timers; timers = []; pending.forEach(fn => fn()); await new Promise(resolve => setImmediate(resolve)) },
  }
}

test('hover/dismiss/reopen, chip children, click-through and navigation cleanup', async () => {
  const ui = mountHover(async () => json({ event: original }))
  let clicks = 0
  ui.chip.addEventListener('click', () => clicks++)
  for (let i = 0; i < 3; i++) {
    ui.enter(); await ui.tick()
    const popover = ui.document.querySelector('.chip-hover-popover')
    assert.ok(popover)
    assert.equal(popover.querySelector('time').dateTime, original.timestamp)
    ui.fire('mouseover', ui.chip, ui.chip.querySelector('span'))
    await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), popover)
    ui.chip.click()
    ui.leave(); await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  }
  assert.equal(clicks, 3)
  ui.enter(); await ui.tick()
  ui.cleanup()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  ui.enter(); await ui.tick()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
})

test('the eye before a chip is its only preview trigger, by the reader\'s Link previews setting; clicking the words still reaches the chip', async () => {
  for (const mode of ['click', 'hover']) {
    const ui = mountHover(async () => json({ event: original }), [], null, async () => false, { mode })
    let clicks = 0
    ui.chip.addEventListener('click', () => clicks++)
    assert.ok(ui.eye, 'an eye stands before the chip')
    assert.equal(ui.eye.nextElementSibling, ui.chip)
    assert.equal(ui.eye.textContent, '', 'the eye adds no text')
    assert.equal(ui.chip.parentElement.querySelectorAll('.tlda-preview-eye').length, 1)

    // Resting on the words previews nothing.
    ui.fire('mouseover', null, ui.chip)
    ui.fire('mouseover', null, ui.chip.querySelector('span'))
    await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null, `${mode}: the words do not preview`)

    // Resting on the eye previews only in Hover mode.
    ui.enter(); await ui.tick()
    assert.equal(Boolean(ui.document.querySelector('.chip-hover-popover')), mode === 'hover', `${mode}: resting on the eye`)
    ui.leave(); await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)

    // Clicking the eye previews in both modes, and is not a click on the chip.
    ui.enter()
    const eyeClick = new ui.eye.ownerDocument.defaultView.MouseEvent('click', { bubbles: true, cancelable: true })
    ui.eye.dispatchEvent(eyeClick)
    await ui.tick()
    assert.ok(ui.document.querySelector('.chip-hover-popover'), `${mode}: clicking the eye`)
    assert.equal(eyeClick.defaultPrevented, true)
    assert.equal(clicks, 0, 'the eye click does not reach the chip')
    ui.leave(); await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null, 'leaving the eye dismisses its preview')

    // Clicking the words does what it always did.
    ui.chip.click()
    assert.equal(clicks, 1)
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
    ui.cleanup()
  }
})

test('chips added to the log later get their eye', async () => {
  const ui = mountHover(async () => json({ event: original }))
  const line = ui.document.createElement('div')
  line.className = 'chat-line'
  line.innerHTML = '<a class="ref-chip" data-token="chat#101">chat#101</a> and <a class="chat-link" href="https://docs.example.test/guide">guide</a> and <a href="#">nothing</a>'
  ui.document.querySelector('#log').appendChild(line)
  await new Promise(resolve => setImmediate(resolve))
  const eyes = Array.from(line.querySelectorAll('.tlda-preview-eye')).map(eye => eye.nextElementSibling.textContent)
  assert.deepEqual(eyes, ['chat#101', 'guide'])
  ui.cleanup()
})

test('late responses cannot reopen dismissed previews or survive navigation', async () => {
  for (const navigate of [false, true]) {
    let resolve
    const ui = mountHover(() => new Promise(done => { resolve = done }))
    ui.enter(); await ui.tick()
    if (navigate) ui.cleanup()
    else ui.leave()
    resolve(json({ event: original }))
    await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
    ui.cleanup()
  }
})

test('moving into the preview permits reading it; leaving it dismisses it', async () => {
  const ui = mountHover(async () => json({ event: original }))
  ui.enter(); await ui.tick()
  const popover = ui.document.querySelector('.chip-hover-popover')
  ui.fire('mouseout', popover)
  await ui.tick()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), popover)
  ui.fire('mouseleave', null, popover)
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  ui.cleanup()
})

test('a slower earlier hover cannot replace the next reference or dismiss its preview', async () => {
  let firstResponse
  const ui = mountHover(url => url.split('?')[0].endsWith('/101')
    ? new Promise(resolve => { firstResponse = resolve })
    : Promise.resolve(json({ event: amendment })))
  ui.enter(); await ui.tick()
  ui.leave()
  ui.chip.dataset.token = 'amend#102'
  ui.enter(); await ui.tick()
  firstResponse(json({ event: original }))
  await ui.tick()
  const popover = ui.document.querySelector('.chip-hover-popover')
  assert.equal(popover.querySelector('time').dateTime, amendment.timestamp)
  assert.match(popover.textContent, /Replacement passage/)
  assert.doesNotMatch(popover.textContent, /Original passage/)
  ui.cleanup()
})

test('unavailable references are visible on hover and can be dismissed', async () => {
  const ui = mountHover(async () => ({ ok: false, status: 403 }))
  ui.enter(); await ui.tick()
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /chat#101 unavailable \(HTTP 403\)/)
  ui.leave(); await ui.tick()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  ui.cleanup()
})

test('legacy message references show their record time without intercepting unrelated chips', async () => {
  const ui = mountHover(async url => url.includes('/999') ? { ok: false, status: 404 } : json({ event: original }), [convertChatEvent(original)])
  ui.chip.dataset.token = '«tlda#msg:101»'
  ui.enter(); await ui.tick()
  assert.equal(ui.document.querySelector('time').dateTime, original.timestamp)
  ui.leave(); await ui.tick()
  ui.chip.dataset.token = '«tlda#msg:999»'
  ui.enter(); await ui.tick()
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /unavailable/)
  ui.leave(); await ui.tick()
  ui.chip.dataset.token = '«tlda#doc:chapter»'
  ui.enter(); await ui.tick()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  ui.cleanup()
})

test('a preview at the viewport edge stays within reach instead of clipping its message', async () => {
  const ui = mountHover(async () => json({ event: original }), [], {
    left: 900, right: 1400, top: -100, bottom: 100, width: 500, height: 200,
  })
  ui.enter(); await ui.tick()
  const popover = ui.document.querySelector('.chip-hover-popover')
  assert.equal(popover.style.left, '516px') // jsdom viewport is 1024px wide
  assert.equal(popover.style.top, '8px')
  assert.equal(popover.style.bottom, 'auto')
  assert.equal(popover.style.boxSizing, 'border-box')
  ui.cleanup()
})

test('document hover distinguishes a real page from a missing page without changing its source location', async () => {
  for (const status of [200, 404]) {
    const requests = []
    const ui = mountHover(async (url, options) => {
      requests.push({ url, options })
      return { ok: status === 200, status }
    })
    ui.chip.className = 'chat-link'
    ui.chip.setAttribute('href', '/docs/course/chapters/lesson.html#L42')
    delete ui.chip.dataset.token
    ui.chip.dataset.docUrl = '/docs/course/chapters/lesson.html'
    ui.chip.dataset.line = '42'
    ui.enter(); await ui.tick()
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://app.example.test/docs/course/chapters/lesson.html#L42')
    assert.equal(requests[0].options.method, 'HEAD')
    assert.equal(requests[0].options.credentials, 'same-origin')
    assert.equal(ui.chip.dataset.linkState, status === 200 ? 'available' : 'unavailable')
    assert.match(ui.document.querySelector('.chip-hover-popover').textContent, status === 200 ? /Document available/ : /unavailable \(HTTP 404\)/)
    assert.equal(ui.chip.dataset.docUrl, '/docs/course/chapters/lesson.html')
    assert.equal(ui.chip.dataset.line, '42')
    ui.leave(); await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
    ui.cleanup()
  }
})

test('a document check does not request external, credential-bearing or historical rendering paths', async () => {
  let calls = 0
  for (const href of ['https://elsewhere.example.test/docs/course/lesson.html', '/docs/course/history/shadow-abcdef0/quarto/lesson.html', '/docs/course/lesson.html?token=private', 'https://user:secret@app.example.test/docs/course/lesson.html', '/docs/course/%zz.html']) {
    const result = await preview.loadDocumentLinkPreview(href, 'https://app.example.test/', () => { calls++; throw Error('Unexpected request') })
    assert.equal(result.state, 'unknown')
    assert.doesNotMatch(result.html, /private|secret/)
  }
  assert.equal(calls, 0)
  const result = await preview.loadDocumentLinkPreview('/docs/course/lesson.html', 'https://app.example.test/', async () => { throw Error('Network unavailable') })
  assert.equal(result.state, 'unknown')
  assert.match(result.html, /Availability check failed: Network unavailable/)
  assert.doesNotMatch(result.html, /Document unavailable/)
})

test('ordinary navigation hover shows its destination without fetching, rewriting or claiming availability', async () => {
  for (const href of ['/docs/course/app/lesson.html#section', 'https://docs.example.test/docs/authoring/lesson.html']) {
    let requests = 0
    const ui = mountHover(() => { requests++; throw Error('Unexpected navigation preflight') })
    ui.chip.className = 'chat-link'
    ui.chip.setAttribute('href', '/docs/course/chapters/lesson.html#L42')
    delete ui.chip.dataset.token
    ui.chip.setAttribute('href', href)
    ui.chip.title = 'Keep the authored caption'
    ui.enter(); await ui.tick()
    const popover = ui.document.querySelector('.chip-hover-popover')
    assert.ok(popover, 'Ordinary navigation needs a hover preview')
    assert.equal(popover.textContent, new URL(href, 'https://app.example.test/').href)
    assert.doesNotMatch(popover.textContent, /available|unavailable/)
    assert.equal(requests, 0)
    assert.equal(ui.chip.getAttribute('href'), href)
    assert.equal(ui.chip.title, 'Keep the authored caption')
    ui.leave(); await ui.tick()
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
    ui.cleanup()
  }
})

test('incoming traffic preserves pending and visible hovers and later references use current events', async () => {
  const first = convertChatEvent({ ...original })
  const later = convertChatEvent({ ...original, text: 'Latest accepted text.' })
  const ui = mountHover(async () => json({ event: original, amendments: [{ ...amendment, text: 'Latest accepted text.' }] }), [first])
  ui.chip.className = 'chat-link'
  delete ui.chip.dataset.token
  ui.chip.href = 'https://docs.example.test/guide'
  ui.enter()
  ui.updateEvents([first, convertChatEvent({ ...amendment })])
  await ui.tick()
  const popover = ui.document.querySelector('.chip-hover-popover')
  assert.ok(popover, 'Incoming traffic must not cancel the pending hover')
  ui.updateEvents([later])
  assert.equal(ui.document.querySelector('.chip-hover-popover'), popover, 'Incoming traffic must not remove the visible preview')
  ui.leave(); await ui.tick()
  ui.chip.className = 'ref-chip'
  ui.chip.dataset.token = 'chat#101'
  ui.enter(); await ui.tick()
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /Latest accepted text/)
  ui.leave(); await ui.tick()
  ui.chip.dataset.token = '«tlda#msg:101»'
  ui.enter(); await ui.tick()
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /Latest accepted text/)
  ui.cleanup()
})

test('destination feedback omits URL credentials and escapes the displayed address', () => {
  const html = preview.renderLinkDestinationPreview('https://reader:password@example.test/guide?project=course&token=private&classroomToken=student#access_token=fragment', 'https://app.example.test/')
  const text = new JSDOM(html).window.document.body.textContent
  assert.doesNotMatch(html, /reader|password|private|student|fragment/)
  assert.match(text, /https:\/\/example.test\/guide\?project=course/)
  assert.match(html, /&amp;/)
  for (const value of ['#section', 'mailto:reader@example.test', 'javascript:alert(1)', ''])
    assert.equal(preview.renderLinkDestinationPreview(value, 'https://app.example.test/'), null)
})

test('reference and annotation wrappers retain precedence over links inside their labels', async () => {
  for (const kind of ['reference', 'annotation']) {
    const ui = mountHover(async () => json({ event: original }))
    ui.chip.className = ''
    delete ui.chip.dataset.token
    ui.chip.href = 'https://docs.example.test/guide'
    const wrapper = ui.document.createElement('span')
    wrapper.className = kind === 'reference' ? 'ref-chip' : 'doc-link'
    if (kind === 'reference') wrapper.dataset.token = 'chat#101'
    ui.chip.replaceWith(wrapper)
    wrapper.appendChild(ui.chip)
    const matches = wrapper.matches.bind(wrapper)
    wrapper.matches = selector => selector === ':hover' ? true : matches(selector)
    ui.enter(); await ui.tick()
    const popover = ui.document.querySelector('.chip-hover-popover')
    if (kind === 'reference') assert.equal(popover?.querySelector('time')?.dateTime, original.timestamp)
    else assert.equal(popover, null)
    ui.cleanup()
  }
})

test('a slide or deck-line link opens the slide preview with its own address, for any project and build', async () => {
  const links = [
    { href: '/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#L1394', data: { line: '1394' } },
    { href: '/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#L1422', data: { line: '1422' } },
    { href: '/docs/course/decks/week.html#their-peers:frame-2', data: { slide: 'their-peers', frame: '2' } },
    { href: '/docs/course/history/shadow-abcdef0/quarto/decks/week.html#L12', data: { line: '12' } },
    // A section link, as the app route and as this origin's absolute URL: no place data at all.
    { href: '/docs/homework-07/app/homework/homework-07.html#warm-up-0', data: {} },
    { href: 'https://app.example.test/docs/homework-07/homework/homework-07.html#warm-up-0', data: {} },
  ]
  for (const link of links) {
    let fetched = 0
    const calls = []
    const ui = mountHover(() => { fetched++; throw Error('An opened slide preview must not also check the document') }, [], null,
      async (href, rect, owner, stillWanted) => { calls.push({ href, rect, owner, wanted: stillWanted() }); return true })
    ui.chip.className = 'chat-link'
    delete ui.chip.dataset.token
    ui.chip.setAttribute('href', link.href)
    if (link.data.line || link.data.slide) ui.chip.dataset.docUrl = link.href.split('#')[0]
    Object.assign(ui.chip.dataset, link.data)
    ui.enter(); await ui.tick()
    assert.equal(calls.length, 1, `${link.href} opens the slide preview`)
    assert.equal(calls[0].href, link.href)
    assert.equal(calls[0].owner, 'shape:hover-test:slide-link')
    assert.equal(calls[0].wanted, true)
    assert.equal(fetched, 0)
    assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
    ui.cleanup()
  }
})

test('a place that is not a slide falls back to the document check, and an ended hover shows nothing', async () => {
  let wanted = null
  const ui = mountHover(async () => ({ ok: true, status: 200 }), [], null, async (_href, _rect, _owner, stillWanted) => {
    ui.leave()
    wanted = stillWanted()
    return false
  })
  ui.chip.className = 'chat-link'
  delete ui.chip.dataset.token
  ui.chip.setAttribute('href', '/docs/course/chapters/lesson.html#L42')
  ui.chip.dataset.docUrl = '/docs/course/chapters/lesson.html'
  ui.chip.dataset.line = '42'
  ui.enter(); await ui.tick()
  assert.equal(wanted, false)
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
  ui.cleanup()
})

test('a slide preview frame loads only this origin\'s document routes, past builds included', () => {
  const base = 'https://app.example.test/?project=homework-07'
  const deck = preview.slidePreviewTarget('/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#L1394', base)
  assert.deepEqual(deck, {
    path: '/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html', project: 'nsw-precision-nov05', version: null,
    file: 'decks/nsw-precision-nov05.html', place: { kind: 'line', line: 1394 },
    href: 'https://app.example.test/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#L1394',
  })
  const past = preview.slidePreviewTarget('https://app.example.test/docs/course/history/shadow-abcdef0/quarto/decks/week.html#their-peers:frame-2', base)
  assert.equal(past.path, '/docs/course/history/shadow-abcdef0/quarto/decks/week.html')
  assert.equal(past.version, 'abcdef0')
  assert.deepEqual(past.place, { kind: 'slide', slideId: 'their-peers', frame: 2 })
  // The app route is the workspace around its page: the frame shows the page, the link opens the workspace.
  const app = preview.slidePreviewTarget('https://app.example.test/docs/homework-07/app/homework/homework-07.html#warm-up-0', base)
  assert.equal(app.path, '/docs/homework-07/homework/homework-07.html')
  assert.equal(app.file, 'homework/homework-07.html')
  assert.equal(app.href, 'https://app.example.test/docs/homework-07/app/homework/homework-07.html#warm-up-0')
  assert.deepEqual(app.place, { kind: 'slide', slideId: 'warm-up-0' })
  for (const href of [
    'https://elsewhere.example.test/docs/course/decks/week.html#L4',
    'https://user:secret@app.example.test/docs/course/decks/week.html#L4',
    '/docs/course/decks/week.html?token=private#L4',
    '/docs/course/decks/week.html',
    '/docs/course/decks/week.html#not a place',
    '/api/projects/course#L4',
    'javascript:alert(1)//#L4',
  ]) assert.equal(preview.slidePreviewTarget(href, base), null, href)
})

test('an agent named in chat renders as an agent-nick and never opens the chip-hover-popover card', async () => {
  const roster = [{ id: 'fleet:daac9052', friendly_name: 'app-lead-carbon', model: 'opus' }]
  const ui = mountHover(async () => { throw new Error('agent-nick uses SkillHoverPane, never chip-hover-popover') }, [], null, async () => false, {
    html: '<span class="agent-nick nick-agent-2" data-agent-id="fleet:daac9052" data-agent-name="app-lead-carbon">app-lead-carbon</span>',
    roster,
  })
  ui.enter(); await ui.tick()
  assert.equal(ui.document.querySelector('.chip-hover-popover'), null, 'agent names must not open a special chip-hover card')
  ui.cleanup()
})

test('a task named in chat previews its brief and latest report from the server', async () => {
  const ui = mountHover(async url => {
    assert.equal(url, '/api/fleet/task-preview/fleet%3Afec9-mwg8lllu')
    return json({ task: { id: 'fleet:fec9-mwg8lllu', status: 'pending', agent: 'fleet:x', description: 'Finish it' }, brief: 'Brief text', latestReport: null })
  }, [], null, async () => false, { html: '<span class="ref-chip" data-task-ref="fleet:fec9-mwg8lllu" data-token="task:fleet:fec9-mwg8lllu">fleet:fec9-mwg8lllu</span>' })
  ui.enter(); await ui.tick(); await ui.tick()
  const popover = ui.document.querySelector('.chip-hover-popover')
  assert.ok(popover)
  assert.match(popover.textContent, /Task fleet:fec9-mwg8lllu · pending · fleet:x/)
  assert.match(popover.textContent, /Brief text/)
  ui.cleanup()
})

test("a file named in a message is read as its sender meant it, with that message's id", async () => {
  const ui = mountHover(async url => {
    assert.equal(url, '/api/file-preview?event=555&path=src%2Fa.ts&line=4')
    return json({ path: 'src/a.ts', startLine: 3, endLineShown: 5, totalLines: 5, content: 'c\nd\ne' })
  }, [], null, async () => false, { html: '<span class="ref-chip" data-file-ref="src/a.ts:4" data-token="file:src/a.ts:4">src/a.ts:4</span>' })
  ui.enter(); await ui.tick(); await ui.tick()
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /src\/a\.ts · lines 3–5 of 5/)
  ui.cleanup()
})

test("a skill's preview eye opens its canvas page or the full Markdown from the guidance project", async () => {
  const { renderMarkdownColumnHtml } = await import('../server/lib/build-markdown.mjs')
  const file = 'skills/staffing/SKILL.md'
  const source = '# Staffing\n\n' + 'A paragraph from the skill.\n\n'.repeat(150) + 'The last instruction.'
  const bounds = { x: 100, y: 200, w: 700, h: 1800 }
  for (const project of ['dot-claude', 'other']) {
    const requests = [], viewerRequests = []
    // Both canvases have the same path. Only the guidance project's page qualifies.
    const shapes = [{ id: 'shape:skill', type: 'html-page', bounds, props: { source: file, url: `/docs/${project}/skills/staffing/SKILL.html` } }]
    const ui = mountHover(async url => {
      requests.push(new URL(url))
      return json({ html: renderMarkdownColumnHtml({ source, title: 'Staffing', isTaskDoc: false }) })
    }, [], null, undefined, { html: preview.autoDereferenceChatHtml('[[staffing]]'), project, shapes, viewerRequests })
    try {
      ui.enter()
      await ui.tick()
      assert.equal(ui.document.querySelector('.chip-hover-popover'), null)
      assert.equal(viewerRequests.length, 1)
      const [viewer] = viewerRequests
      if (project === 'dot-claude') {
        assert.deepEqual(viewer.shapeIds, ['shape:skill'])
        assert.deepEqual(viewer.bounds, bounds)
        assert.equal(viewer.useFullBounds, true)
        assert.equal(requests.length, 0)
      } else {
        assert.equal(requests.length, 1)
        assert.equal(requests[0].pathname, '/api/projects/dot-claude/markdown-preview')
        assert.equal(requests[0].searchParams.get('page'), file)
        assert.equal(viewer.frame.markdownSource.projectName, project)
        assert.equal(viewer.frame.markdownSource.sourceProject, 'dot-claude')
        assert.equal(viewer.frame.markdownSource.eventId, undefined)
        const page = new JSDOM(viewer.frame.srcDoc).window.document
        assert.equal(page.querySelector('h1').textContent, 'Staffing')
        assert.equal([...page.querySelectorAll('p')].at(-1).textContent.trim(), 'The last instruction.')
      }
    } finally { ui.cleanup() }
  }
})

test('a whole-document link in chat shows its availability popover instead of a non-interactive viewer iframe', async () => {
  const opened = []
  const requests = []
  const ui = mountHover(async (url, options) => {
    requests.push({ url, method: options?.method })
    return { ok: true, status: 200 }
  }, [], null, async (...args) => { opened.push(args[0]); return true }, {
    html: '<a class="chat-link" href="/docs/course/decks/d.html" data-doc-url="/docs/course/decks/d.html">deck</a>',
  })
  ui.enter(); await ui.tick()
  assert.deepEqual(opened, [], 'fragmentless /docs/...html links must not open an AnnotationViewer iframe')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'HEAD')
  assert.match(ui.document.querySelector('.chip-hover-popover').textContent, /Document available/)
  ui.cleanup()
})

test('build-internal _assets paths under /docs/ are rejected by doc-place and preview targets and stay ordinary browser links', async () => {
  const assetHref = '/docs/nsw-book-demo/_assets/mx89ylos-1/reader/decks/nsw-identification-nov03.html'
  const base = 'https://app.example.test/?project=course'
  assert.equal(preview.documentPreviewTarget(assetHref, base), null)
  assert.equal(preview.slidePreviewTarget(`${assetHref}#slide-1`, base), null)
  const opened = []
  let fetched = 0
  const ui = mountHover(async () => { fetched++; return { ok: true, status: 200 } }, [], null,
    async (...args) => { opened.push(args[0]); return true }, {
      html: `<a class="chat-link" href="${assetHref}" target="_blank">deck</a>`,
    })
  ui.enter(); await ui.tick()
  assert.deepEqual(opened, [])
  assert.equal(fetched, 0)
  assert.equal(ui.document.querySelector('.chip-hover-popover').textContent, `https://app.example.test${assetHref}`)
  ui.cleanup()
})


test('current chat preview resolves full history despite a partially held original and amendment', async () => {
  const newest = { ...amendment, id: 103, text: 'Third and current.', metadata: { amends: 101, source: { file: '/current.md' } } }
  for (const held of [[], [original], [original, amendment]]) {
    const html = await preview.loadReferencePreview(ref('chat#101'), null, held.map(convertChatEvent), ctx,
      async () => json({ event: original, amendments: [amendment, newest] }))
    const doc = new JSDOM(html).window.document
    assert.equal(doc.querySelector('.message-md-source').content.textContent, newest.text)
    assert.equal(doc.querySelector('.amend-vlabel').textContent, 'V3')
    assert.equal(doc.querySelector('time').dateTime, original.timestamp)
    assert.equal(doc.querySelector('.chat-line').dataset.msgId, '101')
    assert.equal(doc.querySelectorAll('.amend-arrow').length, 0, 'hover label has no unwired controls')
  }
  const m = convertChatEvent(original), amends = [amendment, newest].map(convertChatEvent)
  for (let index = 0; index < 3; index++) {
    const selected = chatMessageVersion(m, amends, index)
    const doc = new JSDOM(renderChatLine(selected, ctx)).window.document
    assert.equal(selected.text, [original, amendment, newest][index].text)
    assert.equal(selected.timestamp, original.timestamp)
    assert.equal(doc.querySelector('.amend-vlabel').textContent, `V${index + 1}`)
    assert.equal(doc.querySelector('[data-dir="back"]').disabled, index === 0)
    assert.equal(doc.querySelector('[data-dir="fwd"]').disabled, index === 2)
  }
})

// Repair B. A person's path in their own message (row 2 on testing d9a8a0437):
// the eye issued no request. Their message to an agent is drawn again each
// time that agent starts or stops thinking, since it turns queued; the eye's
// wait for the absolute path's checkout lookup outlived the chip it was opened
// on, and the preview was dropped without a word.
test("a person's own message drawn again while its eye opens still reads the path, with that message's id", async () => {
  const path = '/Users/you/work/ops/ops/todo-nov23.md'
  const person = 'human:you', agent = 'fleet:busy-agent', timestamp = '2026-11-23T21:48:24.000Z'
  // The cause: the person's row changes with the agent's thinking; an agent's row does not.
  const humanCtx = { ...ctx, isHumanId: id => id.startsWith('human:') }
  const thinking = { ...humanCtx, thinkingAgents: new Map([[agent, Date.parse(timestamp) - 1000]]) }
  const theirs = convertChatEvent({ id: 555, type: 'chat', from: person, recipients: [agent], text: `Row 2 human path: ${path}`, timestamp })
  assert.notEqual(renderChatLine(theirs, humanCtx), renderChatLine(theirs, thinking))
  assert.match(renderChatLine(theirs, thinking), /chat-line from-user chat-queued/)
  const agents = convertChatEvent({ id: 556, type: 'chat', from: agent, recipients: [person], text: 'todo-nov23.md', timestamp })
  assert.equal(renderChatLine(agents, humanCtx), renderChatLine(agents, thinking))

  for (const mode of ['hover', 'click']) {
    const requests = []
    const viewerRequests = []
    let ui
    ui = mountHover(async url => {
      requests.push(String(url))
      if (String(url) === '/api/projects/app-library/directory') {
        // The agent starts thinking while the lookup is out: the row is drawn again.
        const row = ui.document.querySelector('[data-msg-id="555"]')
        row.outerHTML = row.outerHTML.replace('class="chat-line"', 'class="chat-line from-user chat-queued"')
        return json({ sourceDir: '/Users/you/work/app-library' })
      }
      return { ok: true, json: async () => ({ html: '<p id="line-1">todo</p>' }) }
    }, [], null, async () => false, {
      html: `<span class="ref-chip" data-file-ref="${path}" data-token="file:${path}">${path}</span>`,
      project: 'app-library', viewerRequests, mode,
    })
    if (mode === 'hover') ui.enter()
    else { ui.enter(); ui.eye.dispatchEvent(new ui.eye.ownerDocument.defaultView.MouseEvent('click', { bubbles: true, cancelable: true })) }
    for (let i = 0; i < 6; i++) await ui.tick()
    const preview = requests.find(url => url.includes('/api/file-preview'))
    assert.ok(preview, `${mode}: the eye issues the file-preview request (requests: ${JSON.stringify(requests)})`)
    const query = new URL(preview).searchParams
    assert.equal(query.get('event'), '555')
    assert.equal(query.get('path'), path)
    assert.equal(query.get('render'), 'markdown')
    assert.equal(viewerRequests.length, 1, `${mode}: the viewer opens`)
    assert.equal(viewerRequests[0].frame.srcDoc, '<p id="line-1">todo</p>')
    ui.cleanup()
  }
})

// Repair A. Before 85dd486 a `file:line` chip previewed a window at that line;
// the Markdown viewer that replaced it opened every `:N` at the top.
test('a Markdown path:N chip opens the viewer at line N, and path:N-M marks those lines', async () => {
  const { renderMarkdownHover } = await import('../server/lib/markdown-hover-preview.mjs')
  // One list item per source line: line N's block is "Item N".
  const source = Array.from({ length: 80 }, (_, i) => `- Item ${i + 1}`).join('\n')
  const html = renderMarkdownHover(source, 'notes/plan.md')
  for (const [written, place] of [['notes/plan.md:40', { kind: 'line', line: 40 }], ['notes/plan.md:40-42', { kind: 'line', line: 40, endLine: 42 }]]) {
    const requests = []
    const viewerRequests = []
    const ui = mountHover(async url => {
      requests.push(String(url))
      return { ok: true, json: async () => ({ html }) }
    }, [], null, async () => false, {
      html: `<span class="ref-chip" data-file-ref="${written}" data-token="file:${written}">${written}</span>`, viewerRequests,
    })
    ui.enter()
    for (let i = 0; i < 6; i++) await ui.tick()
    assert.equal(new URL(requests[0]).searchParams.get('path'), 'notes/plan.md')
    assert.equal(viewerRequests.length, 1)
    const frame = viewerRequests[0].frame
    assert.deepEqual(frame.place, place, `${written}: the viewer is asked for the line`)
    ui.cleanup()

    // The viewer, on its loaded page, shows that place.
    const { showLinePlace, initialSrc } = await import('../src/slideFramePlace.ts')
    assert.equal(initialSrc(frame), null, 'the preview is its own page, not a route')
    const page = new JSDOM(frame.srcDoc)
    const scrolled = []
    page.window.HTMLElement.prototype.scrollIntoView = function (options) { scrolled.push([this, options]) }
    showLinePlace(page.window.document, frame.place)
    assert.equal(scrolled.length, 1)
    assert.equal(scrolled[0][0].textContent.trim(), 'Item 40', `${written}: line 40's block is scrolled into view`)
    assert.deepEqual(scrolled[0][1], { block: 'start' })
    const marked = [...page.window.document.querySelectorAll('li')].filter(li => li.style.background).map(li => li.textContent.trim())
    assert.deepEqual(marked, place.endLine ? ['Item 40', 'Item 41', 'Item 42'] : [], `${written}: marked lines`)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createHtmlFrameController } from '../src/htmlFrameUpdate'
import { noteHtmlIframeLoaded, noteHtmlIframeUpdateFailed, whenHtmlIframeLoaded, disposeHtmlIframeLoadWaiters } from '../src/htmlIframeRegistry'

function setup() {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const commits: Array<{ frame: HTMLIFrameElement }> = []
  const errors: string[] = []
  const controller = createHtmlFrameController(host, {
    onCommit: (frame) => { commits.push({ frame }) },
    onError: (url) => { errors.push(url) },
    isFailed: frame => frame.dataset.failed === 'true',
  })
  const frame = () => host.lastElementChild as HTMLIFrameElement
  const load = (f = frame()) => f.dispatchEvent(new dom.window.Event('load'))
  return { dom, host, commits, errors, controller, frame, load, close() { controller.dispose(); dom.window.close() } }
}

test('holding the visible URL cancels a staging reload without replacing the frame', async () => {
  const s = setup()
  try {
    const first = s.controller.setUrl('/one.html'); s.load(); await first
    const visible = s.controller.getFrame()
    void s.controller.setUrl('/one.html?_tldaReload=2')
    const staging = s.frame()
    assert.notEqual(staging, visible)
    await s.controller.setUrl('/one.html')
    assert.equal(s.controller.getFrame(), visible)
    assert.equal(staging.isConnected, false)
    assert.equal(s.host.children.length, 1)
    assert.equal(s.commits.length, 1)
  } finally { s.close() }
})

test('replacement is hidden until loaded; a failed update leaves the previous frame visible', async () => {
  const s = setup()
  try {
    const first = s.controller.setUrl('/one.html'); const old = s.frame(); s.load(); await first
    const second = s.controller.setUrl('/two.html'); const next = s.frame()
    assert.equal(old.isConnected, true)
    assert.equal(next.style.visibility, 'hidden')
    s.load(); await second
    assert.equal(old.isConnected, false)
    assert.equal(next.style.visibility, '')
    const failed = s.controller.setUrl('/bad.html'); s.frame().dataset.failed = 'true'; s.load(); await failed
    assert.equal(s.controller.getFrame(), next)
    assert.equal(s.host.children.length, 1)
    assert.deepEqual(s.errors, ['/bad.html'])
  } finally { s.close() }
})

test('rapid updates discard superseded staging frames and disposal removes both frames', async () => {
  const s = setup()
  try {
    const first = s.controller.setUrl('/one.html'); s.load(); await first
    const second = s.controller.setUrl('/two.html'); const stale = s.frame()
    const third = s.controller.setUrl('/three.html'); const current = s.frame()
    assert.equal(stale.isConnected, false)
    s.load(stale); await second
    assert.equal(s.commits.length, 1)
    s.load(current); await third
    assert.equal(s.controller.getFrame(), current)
    void s.controller.setUrl('/four.html')
    s.controller.dispose()
    assert.equal(s.host.children.length, 0)
  } finally { s.close() }
})

test('failed and successful reloads settle only their matching waiters', async () => {
  const s = setup(); const id = 'shape:hot-update-test'
  try {
    const a = whenHtmlIframeLoaded(id, '/page.html?_tldaReload=1')
    const b = whenHtmlIframeLoaded(id, '/page.html?_tldaReload=2')
    noteHtmlIframeUpdateFailed(id, '/page.html?_tldaReload=1')
    assert.equal(await a.loaded, false)
    const f = s.dom.window.document.createElement('iframe')
    f.src = '/page.html?_tldaReload=2&_tldaShape=shape:hot-update-test'
    noteHtmlIframeLoaded(id, f)
    assert.equal(await b.loaded, true)
  } finally { disposeHtmlIframeLoadWaiters(id); s.close() }
})

test('cross-origin helper access cannot reject an otherwise loaded replacement', async () => {
  const s = setup()
  try {
    const first = s.controller.setUrl('https://other.test/one.html'); s.load(); await first
    const old = s.frame()
    Object.defineProperty(old, 'contentWindow', { get() { throw new s.dom.window.DOMException('Cross-origin', 'SecurityError') } })
    const second = s.controller.setUrl('https://other.test/two.html')
    const next = s.frame()
    Object.defineProperty(next, 'contentWindow', { get() { throw new s.dom.window.DOMException('Cross-origin', 'SecurityError') } })
    s.load(next); await second
    assert.equal(s.controller.getFrame(), next)
    assert.equal(old.isConnected, false)
    assert.equal(s.errors.length, 0)
  } finally { s.close() }
})

test('staging keeps latest startup reports for commit without replaying gestures or stale generations', async () => {
  const s = setup()
  const accepted: unknown[] = []
  const send = (frame: HTMLIFrameElement, data: unknown) => s.dom.window.dispatchEvent(new s.dom.window.MessageEvent('message', { data, source: frame.contentWindow }))
  s.dom.window.addEventListener('message', event => {
    if (event.source === s.controller.getFrame()?.contentWindow) accepted.push(event.data)
  })
  try {
    const first = s.controller.setUrl('/one.html'); s.load(); await first
    const second = s.controller.setUrl('/two.html'); const next = s.frame()
    send(next, { type: 'tlda-resize', height: 10 })
    send(next, { type: 'tlda-resize', height: 20 })
    send(next, { type: 'tlda-doc-health', report: { broken: ['math'] } })
    send(next, { type: 'tlda-navigate', anchor: 'never-replay' })
    assert.deepEqual(accepted, [])
    s.load(); await second
    assert.deepEqual(accepted, [{ type: 'tlda-resize', height: 20 }, { type: 'tlda-doc-health', report: { broken: ['math'] } }])
    const third = s.controller.setUrl('/three.html'); const stale = s.frame()
    send(stale, { type: 'tlda-resize', height: 30 })
    const fourth = s.controller.setUrl('/four.html')
    s.load(); await fourth
    s.load(stale); await third
    assert.deepEqual(accepted, [{ type: 'tlda-resize', height: 20 }, { type: 'tlda-doc-health', report: { broken: ['math'] } }])
  } finally { s.close() }
})

test('the previous frame is removed before commit and before the startup reports replay', async () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const framesAt: Record<string, number> = {}
  const frameCount = () => host.querySelectorAll('iframe').length
  const controller = createHtmlFrameController(host, {
    onCommit: () => { framesAt.commit = frameCount() },
    onError: () => {},
    isFailed: () => false,
  })
  dom.window.addEventListener('message', event => {
    if (event.data?.type === 'tlda-deck-extent') framesAt.replay = frameCount()
  })
  try {
    const first = controller.setUrl('/one.html'); host.lastElementChild!.dispatchEvent(new dom.window.Event('load')); await first
    const second = controller.setUrl('/two.html'); const next = host.lastElementChild as HTMLIFrameElement
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-deck-extent' }, source: next.contentWindow }))
    next.dispatchEvent(new dom.window.Event('load')); await second
    // A lookup of "the shape's frame" during commit or the replay takes the first
    // iframe in document order; it must already be the replacement.
    assert.equal(framesAt.commit, 1, 'only the replacement is in the document at commit')
    assert.equal(framesAt.replay, 1, 'only the replacement is in the document while startup reports replay')
    assert.equal(controller.getFrame(), next)
  } finally { controller.dispose(); dom.window.close() }
})

function addressedSetup(wait = 4000) {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const want = { indexh: 3, indexv: 1, current: 2 }
  const commits: HTMLIFrameElement[] = []
  const controller = createHtmlFrameController(host, {
    onCommit: frame => { commits.push(frame) },
    onError: () => {},
    isFailed: () => false,
    address: url => (url.includes('same-document') ? want : null),
    addressWaitMs: wait,
  })
  const sent: Array<{ type: string; indexh?: number; indexv?: number; current?: number }> = []
  const watch = (frame: HTMLIFrameElement) => {
    Object.defineProperty(frame.contentWindow!, 'postMessage', { configurable: true, value: (message: any) => sent.push(message) })
  }
  const report = (frame: HTMLIFrameElement, data: Record<string, unknown>) =>
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-fragment-state', ...data }, source: frame.contentWindow }))
  return { dom, host, want, commits, controller, sent, watch, report, close() { controller.dispose(); dom.window.close() } }
}

test('a reloaded deck is brought to where it was while hidden, and revealed only once it reports being there', async () => {
  const s = addressedSetup()
  try {
    const first = s.controller.setUrl('/same-document?_tldaReload=1'); const old = s.host.lastElementChild as HTMLIFrameElement
    old.dispatchEvent(new s.dom.window.Event('load')); await first
    const second = s.controller.setUrl('/same-document?_tldaReload=2'); const next = s.host.lastElementChild as HTMLIFrameElement
    s.watch(next)
    next.dispatchEvent(new s.dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(next.style.visibility, 'hidden', 'the replacement stays hidden while it is not yet at the address')
    assert.deepEqual(s.sent.slice(0, 2), [
      { type: 'tlda-slide-goto', indexh: 3, indexv: 1 },
      { type: 'tlda-fragment-goto', indexh: 3, indexv: 1, current: 2 },
    ], 'the hidden replacement is addressed to the slide and fragment step the outgoing frame is on')
    s.report(next, { indexh: 0, indexv: 0, current: 0 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(next.style.visibility, 'hidden', 'a report from its first slide does not reveal it')
    s.report(next, { indexh: 3, indexv: 1, current: 2 })
    // The report that satisfies the wait is replayed to the page after commit. A browser
    // refuses to dispatch an event that is still being dispatched, so the reveal must not
    // happen inside the report's own dispatch or its microtasks.
    await Promise.resolve()
    assert.equal(next.style.visibility, 'hidden', 'not revealed within the report\'s own dispatch')
    await second
    assert.equal(next.style.visibility, '')
    assert.equal(old.isConnected, false)
    assert.equal(s.controller.getFrame(), next)
  } finally { s.close() }
})

test('a reader step on the visible frame while the replacement settles is where the replacement is revealed', async () => {
  const s = addressedSetup()
  try {
    const first = s.controller.setUrl('/same-document?_tldaReload=1'); const old = s.host.lastElementChild as HTMLIFrameElement
    old.dispatchEvent(new s.dom.window.Event('load')); await first
    const second = s.controller.setUrl('/same-document?_tldaReload=2'); const next = s.host.lastElementChild as HTMLIFrameElement
    s.watch(next)
    next.dispatchEvent(new s.dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(s.sent.at(-1), { type: 'tlda-fragment-goto', indexh: 3, indexv: 1, current: 2 }, 'settling at the place read when it loaded')
    // The reader steps the visible frame back one step meanwhile; the deck shape records it.
    s.want.current = 1
    s.report(next, { indexh: 3, indexv: 1, current: 2 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(next.style.visibility, 'hidden', 'not revealed at the stale place')
    assert.deepEqual(s.sent.at(-1), { type: 'tlda-fragment-goto', indexh: 3, indexv: 1, current: 1 }, 'settling again where the reader is now')
    s.report(next, { indexh: 3, indexv: 1, current: 1 })
    await second
    assert.equal(next.style.visibility, '')
    assert.equal(s.controller.getFrame(), next)
  } finally { s.close() }
})

test('a replacement that never reports its address is still revealed after the bound', async () => {
  const s = addressedSetup(60)
  try {
    const first = s.controller.setUrl('/same-document?_tldaReload=1'); s.host.lastElementChild!.dispatchEvent(new s.dom.window.Event('load')); await first
    const second = s.controller.setUrl('/same-document?_tldaReload=2'); const next = s.host.lastElementChild as HTMLIFrameElement
    s.watch(next)
    next.dispatchEvent(new s.dom.window.Event('load')); await second
    assert.equal(next.style.visibility, '')
    assert.equal(s.controller.getFrame(), next)
  } finally { s.close() }
})

test('a different document is revealed at once, without being addressed', async () => {
  const s = addressedSetup()
  try {
    const first = s.controller.setUrl('/same-document?_tldaReload=1'); s.host.lastElementChild!.dispatchEvent(new s.dom.window.Event('load')); await first
    const second = s.controller.setUrl('/another-document.html'); const next = s.host.lastElementChild as HTMLIFrameElement
    s.watch(next)
    next.dispatchEvent(new s.dom.window.Event('load')); await second
    assert.equal(next.style.visibility, '')
    assert.deepEqual(s.sent.filter(m => m.type.endsWith('-goto')), [], 'it is not sent to a slide address')
  } finally { s.close() }
})

test('onStaging says when a replacement for the visible frame is being prepared, and when it stops', async () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const said: boolean[] = []
  const controller = createHtmlFrameController(host, {
    onCommit: () => {}, onError: () => {}, isFailed: () => false, onStaging: preparing => said.push(preparing),
  })
  try {
    const first = controller.setUrl('/doc?_tldaReload=1')
    ;(host.lastElementChild as HTMLIFrameElement).dispatchEvent(new dom.window.Event('load')); await first
    assert.deepEqual(said, [], 'the first frame is not a replacement')
    // A replacement, set aside by a newer one before it loads.
    void controller.setUrl('/doc?_tldaReload=2')
    assert.deepEqual(said, [true])
    const third = controller.setUrl('/doc?_tldaReload=3')
    assert.deepEqual(said, [true, false, true], 'the set-aside one ends, the newer one starts')
    ;(host.lastElementChild as HTMLIFrameElement).dispatchEvent(new dom.window.Event('load')); await third
    assert.deepEqual(said, [true, false, true, false], 'committed')
  } finally { controller.dispose(); dom.window.close() }
})

test('onStaging ends, naming the frame it started for, when the replacement fails, is cancelled, or the controller is disposed', async () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const said: Array<[boolean, HTMLIFrameElement]> = []
  let fail = false
  const controller = createHtmlFrameController(host, {
    onCommit: () => {}, onError: () => {}, isFailed: () => fail, onStaging: (preparing, outgoing) => said.push([preparing, outgoing]),
  })
  try {
    const first = controller.setUrl('/doc?_tldaReload=1')
    const visible = host.lastElementChild as HTMLIFrameElement
    visible.dispatchEvent(new dom.window.Event('load')); await first
    // Fails: the replacement loads an error document.
    fail = true
    const failing = controller.setUrl('/doc?_tldaReload=2')
    ;(host.lastElementChild as HTMLIFrameElement).dispatchEvent(new dom.window.Event('load')); await failing
    assert.deepEqual(said, [[true, visible], [false, visible]], 'failed')
    fail = false
    // Cancelled: the visible frame's own URL is asked for again.
    void controller.setUrl('/doc?_tldaReload=3')
    await controller.setUrl('/doc?_tldaReload=1')
    assert.deepEqual(said.slice(2), [[true, visible], [false, visible]], 'cancelled')
    // Disposed while a replacement is being prepared.
    void controller.setUrl('/doc?_tldaReload=4')
    controller.dispose()
    assert.deepEqual(said.slice(4), [[true, visible], [false, visible]], 'disposed')
  } finally { dom.window.close() }
})

test('beforeTarget is awaited inside the preparation, before the outgoing frame\'s place is read; a newer build meanwhile supersedes', async () => {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const events: string[] = []
  let release!: () => void
  const controller = createHtmlFrameController(host, {
    onCommit: () => events.push('commit'), onError: () => {}, isFailed: () => false,
    onStaging: preparing => events.push(preparing ? 'preparing' : 'prepared'),
    beforeTarget: outgoing => { events.push(`wait ${outgoing === visible}`); return new Promise<void>(resolve => { release = resolve }) },
    address: () => { events.push('read'); return null },
  })
  let visible: HTMLIFrameElement | null = null
  try {
    const first = controller.setUrl('/doc?_tldaReload=1')
    visible = host.lastElementChild as HTMLIFrameElement
    visible.dispatchEvent(new dom.window.Event('load')); await first
    events.length = 0
    const second = controller.setUrl('/doc?_tldaReload=2')
    ;(host.lastElementChild as HTMLIFrameElement).dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(events, ['preparing', 'wait true'], 'waiting, inside the preparation, before any read')
    // A newer build arrives while it waits: the older one is set aside and reads nothing.
    const third = controller.setUrl('/doc?_tldaReload=3')
    release()
    await second
    assert.ok(!events.includes('read') || events.indexOf('read') > events.lastIndexOf('wait true'))
    ;(host.lastElementChild as HTMLIFrameElement).dispatchEvent(new dom.window.Event('load'))
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await third
    assert.deepEqual(events, ['preparing', 'wait true', 'prepared', 'preparing', 'wait true', 'read', 'prepared', 'commit'])
  } finally { controller.dispose(); dom.window.close() }
})

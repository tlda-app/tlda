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

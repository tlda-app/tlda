import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createHtmlFrameController } from './htmlFrameUpdate'
import { noteHtmlIframeLoaded, noteHtmlIframeUpdateFailed, whenHtmlIframeLoaded, disposeHtmlIframeLoadWaiters } from './htmlIframeRegistry'

function setup() {
  const dom = new JSDOM('<div id="host"></div>', { url: 'https://example.test/' })
  const host = dom.window.document.getElementById('host')!
  const commits: Array<{ frame: HTMLIFrameElement; mode: string }> = []
  const errors: string[] = []
  const controller = createHtmlFrameController(host, {
    onCommit: (frame, mode) => { commits.push({ frame, mode }) },
    onError: (url) => { errors.push(url) },
    isFailed: frame => frame.dataset.failed === 'true', anchorY: () => 0,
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

test('patch commits update the logical reload token without navigating; failed fetches retain it', async () => {
  const s = setup(); const previousFetch = globalThis.fetch
  try {
    const first = s.controller.setUrl('https://example.test/page.html?_tldaReload=1'); s.load(); await first
    const old = s.frame()
    ;(old.contentWindow as any).__tldaHtmlUpdate = { apply: async () => ({ applied: true }) }
    globalThis.fetch = async () => new Response('<html></html>')
    await s.controller.setUrl('https://example.test/page.html?_tldaReload=2')
    assert.match(old.src, /Reload=1/)
    assert.match(old.getAttribute('data-tlda-loaded-url')!, /Reload=2/)
    assert.equal(s.commits.at(-1)?.mode, 'patch')
    globalThis.fetch = async () => new Response('error', { status: 500 })
    await s.controller.setUrl('https://example.test/page.html?_tldaReload=3')
    assert.equal(s.host.children.length, 1)
    assert.match(old.getAttribute('data-tlda-loaded-url')!, /Reload=2/)
    assert.equal(s.errors.length, 1)
  } finally { globalThis.fetch = previousFetch; s.close() }
})

test('failed and patched reloads settle only their matching waiters', async () => {
  const s = setup(); const id = 'shape:hot-update-test'
  try {
    const a = whenHtmlIframeLoaded(id, '/page.html?_tldaReload=1')
    const b = whenHtmlIframeLoaded(id, '/page.html?_tldaReload=2')
    noteHtmlIframeUpdateFailed(id, '/page.html?_tldaReload=1')
    assert.equal(await a.loaded, false)
    const f = s.dom.window.document.createElement('iframe')
    f.src = '/page.html?_tldaReload=1'
    f.setAttribute('data-tlda-loaded-url', 'https://example.test/page.html?_tldaReload=2&_tldaShape=shape:hot-update-test')
    noteHtmlIframeLoaded(id, f)
    assert.equal(await b.loaded, true)
  } finally { disposeHtmlIframeLoadWaiters(id); s.close() }
})

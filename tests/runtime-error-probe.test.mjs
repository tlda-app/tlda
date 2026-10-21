import assert from 'node:assert/strict'
import test from 'node:test'

const priorWindow = globalThis.window
globalThis.window = {
  location: { origin: 'https://app.test', search: '' },
  localStorage: { getItem: () => null },
  __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://app.test', ws: 'wss://app.test' },
    store: { http: 'https://app.test', ws: 'wss://app.test' }, licenseKey: '', pages: 'store',
  },
}
const { hasRuntimeProbeBasePath, loadRuntimeProbePage, loadRuntimeProbePages, runtimeProbeUrls, subscribeRuntimeProbe } = await import('../src/runtimeErrorProbeCore.ts')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeDocument() {
  const frames = []
  return {
    frames,
    body: { appendChild: frame => frames.push(frame) },
    createElement: () => {
      const listeners = new Map()
      return {
        style: {},
        setAttribute() {},
        addEventListener(type, handler) { listeners.set(type, handler) },
        fire(type) { listeners.get(type)?.() },
        remove() { this.removed = true },
      }
    },
  }
}

test.after(() => { globalThis.window = priorWindow })

test('reload signal selects rebuilt HTML pages and carries the existing URL auth', () => {
  const urls = runtimeProbeUrls('/docs/my book/', {
    view: { kind: 'html-pages' },
    pages: [{ file: 'chapters/one page.html' }, { file: 'two.html' }],
  }, { type: 'partial', pages: [1], timestamp: 44 })
  assert.deepEqual(urls, ['/docs/my%20book/two.html?_tldaReload=44'])
  assert.doesNotMatch(urls[0], /_tldaShape=/, 'the hidden load must never alias an on-canvas shape')
})

test('non-page and malformed reload signals load every applicable page rather than inventing page indexes', () => {
  const manifest = { view: { kind: 'slides' }, pages: [{ file: 'deck.html' }, { file: 'notes.html' }] }
  assert.equal(runtimeProbeUrls('/docs/book/', manifest, { pages: 2, timestamp: 44 }).length, 2)
  assert.deepEqual(runtimeProbeUrls('/docs/book/', { ...manifest, view: { kind: 'svg-pages' } }, { timestamp: 44 }), [])
})

test('hidden runtime probe holds through the capability settle window then removes its frame', async () => {
  const doc = fakeDocument()
  const probe = loadRuntimeProbePage('/docs/book/ch1.html', doc, 0, 100)
  assert.equal(doc.frames.length, 1)
  assert.match(doc.frames[0].style.cssText, /left:-1px/, 'the frame is offscreen, not a canvas shape')
  doc.frames[0].fire('load')
  assert.equal(await probe.loaded, true)
  assert.equal(doc.frames[0].removed, true)
})

test('cancelling a hidden runtime probe removes it and never reads as a completed load', async () => {
  const doc = fakeDocument()
  const probe = loadRuntimeProbePage('/docs/book/ch1.html', doc, 10, 100)
  probe.dispose()
  assert.equal(await probe.loaded, false)
  assert.equal(doc.frames[0].removed, true)
})

test('deck diagnostics use the authored viewport and still settle and remove the hidden frame', async () => {
  let listener
  const doc = fakeDocument()
  const stop = subscribeRuntimeProbe({ basePath: '/docs/deck/' }, {
    onReload: callback => { listener = callback; return () => {} },
    isConnected: () => true,
    fetchManifest: async () => ({ view: { kind: 'slides' }, pages: [{ file: 'deck.html', width: 1290, height: 1000 }] }),
    loadPages: (urls, options) => loadRuntimeProbePages(urls, { ...options, document: doc, settleMs: 0, timeoutMs: 100 }),
  })
  listener({ type: 'full', timestamp: 44 })
  await new Promise(setImmediate)
  const frame = doc.frames[0]
  assert.match(frame.style.cssText, /width:1290px;height:1000px/)
  assert.match(frame.style.cssText, /left:-1290px;top:-1000px/)
  assert.match(frame.style.cssText, /opacity:0;pointer-events:none/)
  assert.equal(frame.src, '/docs/deck/deck.html?_tldaReload=44')
  frame.fire('load')
  await wait(5)
  assert.equal(frame.removed, true)
  stop()
})

test('a slow load still receives its complete post-load settle interval', async () => {
  const doc = fakeDocument()
  const probe = loadRuntimeProbePage('/docs/book/ch1.html', doc, 50, 100)
  await wait(80)
  doc.frames[0].fire('load')
  await wait(35)
  assert.equal(doc.frames[0].removed, undefined, 'the pre-load timeout must not remove a loaded frame before its settle window')
  assert.equal(await probe.loaded, true)
  assert.equal(doc.frames[0].removed, true)
})

test('without a connected client, a reload signal performs no eager fetch or page load', () => {
  let listener
  let fetches = 0
  let loads = 0
  const stop = subscribeRuntimeProbe({ basePath: '/docs/book/' }, {
    onReload: callback => { listener = callback; return () => {} },
    isConnected: () => false,
    fetchManifest: async () => { fetches++; return { view: { kind: 'html-pages' }, pages: [] } },
    loadPages: async () => { loads++ },
  })
  listener({ type: 'full', timestamp: 44 })
  stop()
  assert.equal(fetches, 0)
  assert.equal(loads, 0)
})

test('a replacement reload signal disposes an already-mounted stale probe', async () => {
  let listener
  const manifestResolvers = []
  const doc = fakeDocument()
  const firstProbe = loadRuntimeProbePage('/docs/book/old.html', doc, 10_000, 10_000)
  const stop = subscribeRuntimeProbe({ basePath: '/docs/book/' }, {
    onReload: callback => { listener = callback; return () => {} },
    isConnected: () => true,
    fetchManifest: () => new Promise(resolve => { manifestResolvers.push(resolve) }),
    loadPages: async (urls, options) => {
      const probe = urls[0] === '/docs/book/old.html?_tldaReload=1' ? firstProbe : loadRuntimeProbePage(urls[0], doc, 10_000, 10_000)
      const unregister = options.onProbe?.(probe)
      try { await probe.loaded } finally { unregister?.() }
    },
  })
  listener({ type: 'full', timestamp: 1 })
  manifestResolvers.shift()({ view: { kind: 'html-pages' }, pages: [{ file: 'old.html' }] })
  await Promise.resolve()
  listener({ type: 'full', timestamp: 2 })
  manifestResolvers.shift()({ view: { kind: 'html-pages' }, pages: [{ file: 'new.html' }] })
  await Promise.resolve()
  assert.equal(await firstProbe.loaded, false)
  assert.equal(doc.frames[0].removed, true)
  assert.equal(doc.frames.length, 2)
  assert.equal(doc.frames[1].removed, undefined)
  stop()
})

test('subscription cleanup disposes an already-mounted probe', async () => {
  let listener
  const doc = fakeDocument()
  const probe = loadRuntimeProbePage('/docs/book/ch1.html', doc, 10_000, 10_000)
  const stop = subscribeRuntimeProbe({ basePath: '/docs/book/' }, {
    onReload: callback => { listener = callback; return () => {} },
    isConnected: () => true,
    fetchManifest: async () => ({ view: { kind: 'html-pages' }, pages: [{ file: 'ch1.html' }] }),
    loadPages: async (urls, options) => {
      const unregister = options.onProbe?.(probe)
      try { await probe.loaded } finally { unregister?.() }
    },
  })
  listener({ type: 'full', timestamp: 1 })
  await Promise.resolve()
  stop()
  assert.equal(await probe.loaded, false)
  assert.equal(doc.frames[0].removed, true)
})

test('documents without a usable base path do not mount a runtime probe', () => {
  assert.equal(hasRuntimeProbeBasePath({}), false)
  assert.equal(hasRuntimeProbeBasePath({ basePath: '' }), false)
  assert.equal(hasRuntimeProbeBasePath({ basePath: '/docs/book/' }), true)
})

function probeView(fetchManifest) {
  let listener
  const doc = fakeDocument()
  const fetches = []
  const stop = subscribeRuntimeProbe({ basePath: '/docs/deck/' }, {
    onReload: callback => { listener = callback; return () => {} },
    isConnected: () => true,
    fetchManifest: async (...args) => {
      fetches.push(args)
      return fetchManifest ? fetchManifest(...args) : { view: { kind: 'slides' }, pages: [{ file: 'deck.html' }] }
    },
    loadPages: (urls, options) => loadRuntimeProbePages(urls, { ...options, document: doc, settleMs: 0, timeoutMs: 100 }),
  })
  return { doc, fetches, stop, receive: signal => listener(signal) }
}

test('a paused view creates no hidden frames and resumes only its latest signal; another view stays live', async () => {
  const held = probeView(), live = probeView()
  held.stop.setPaused(true)
  held.receive({ type: 'full', timestamp: 1 })
  held.receive({ type: 'full', timestamp: 2 })
  live.receive({ type: 'full', timestamp: 2 })
  await new Promise(setImmediate)
  assert.equal(held.fetches.length, 0)
  assert.equal(held.doc.frames.length, 0)
  assert.equal(live.doc.frames.length, 1, 'unpaused diagnostics still execute')
  held.stop.setPaused(false)
  held.stop.setPaused(false)
  await new Promise(setImmediate)
  assert.equal(held.fetches.length, 1)
  assert.equal(held.doc.frames.length, 1)
  assert.match(held.doc.frames[0].src, /_tldaReload=2$/)
  held.stop(); live.stop()
  held.receive({ type: 'full', timestamp: 3 })
  held.stop.setPaused(false)
  assert.equal(held.fetches.length, 1, 'disposed views cannot resume pending work')
})

test('pausing during manifest fetch prevents late hidden frame creation', async () => {
  let resolveManifest
  const view = probeView(() => new Promise(resolve => { resolveManifest = resolve }))
  view.receive({ type: 'full', timestamp: 1 })
  view.stop.setPaused(true)
  assert.equal(view.fetches[0][1].aborted, true)
  resolveManifest({ view: { kind: 'slides' }, pages: [{ file: 'deck.html' }] })
  await new Promise(setImmediate)
  assert.equal(view.doc.frames.length, 0)
  view.stop()
})

test('pausing removes an in-flight hidden frame and resumes one latest pending frame', async () => {
  const view = probeView()
  view.receive({ type: 'full', timestamp: 1 })
  await new Promise(setImmediate)
  assert.equal(view.doc.frames.length, 1)
  view.stop.setPaused(true)
  assert.equal(view.doc.frames[0].removed, true)
  view.receive({ type: 'full', timestamp: 2 })
  view.receive({ type: 'full', timestamp: 3 })
  await new Promise(setImmediate)
  assert.equal(view.doc.frames.length, 1)
  view.stop.setPaused(false)
  await new Promise(setImmediate)
  assert.equal(view.doc.frames.length, 2)
  assert.match(view.doc.frames[1].src, /_tldaReload=3$/)
  view.stop()
})

test('held disjoint partial signals diagnose the latest manifest without losing an earlier page', async () => {
  const view = probeView(async () => ({ view: { kind: 'html-pages' }, pages: [{ file: 'one.html' }, { file: 'two.html' }] }))
  view.stop.setPaused(true)
  view.receive({ type: 'partial', pages: [0], timestamp: 1 })
  view.receive({ type: 'partial', pages: [1], timestamp: 2 })
  view.stop.setPaused(false)
  await new Promise(setImmediate)
  assert.deepEqual(view.doc.frames.map(frame => frame.src), ['/docs/deck/one.html?_tldaReload=2', '/docs/deck/two.html?_tldaReload=2'])
  view.stop()
})

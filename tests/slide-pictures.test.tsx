import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { webcrypto } from 'node:crypto'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { PictureDeck } from '../src/slidePictures'
import type { collectDeckLinear, LinearFrame } from '../src/linearizeDeckExport'

Object.assign(globalThis, { React })

const previousWindow = globalThis.window
test.before(() => { Object.assign(globalThis, { window: { location: { href: 'https://example.test/' } } }) })
test.after(() => { Object.assign(globalThis, { window: previousWindow }) })

let finish: (() => void) | undefined
let running = 0, maximum = 0, captures = 0
type CaptureOptions = NonNullable<Parameters<typeof collectDeckLinear>[1]>
let captureFrames: ((opts: CaptureOptions, url: string) => Promise<{ frames: LinearFrame[] }>) | undefined
Object.assign(globalThis, { pictureCapture: async (url: string, opts: NonNullable<Parameters<typeof collectDeckLinear>[1]>) => {
  captures++; running++; maximum = Math.max(maximum, running)
  try {
    if (captureFrames) return await captureFrames(opts, url)
    await new Promise<void>((resolve, reject) => {
      finish = resolve
      opts.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
    const frames = opts.captureSlideMap!.map(slide => pictureFrame(slide.id, opts.captureSlidePngs!.pixelWidth!))
    for (const frame of frames) await opts.onFrame?.(frame)
    return { frames }
  } finally { running-- }
} })
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/SlidePicture.css')) return { shortCircuit: true, format: 'module', source: '' }
  if (url.endsWith('/src/linearizeDeckExport.ts')) return { shortCircuit: true, format: 'module',
    source: 'export const WALK_VERSION = 23; export const viewerGround = () => undefined; export const collectDeckLinear = (...args) => globalThis.pictureCapture(...args)' }
  return next(url, context)
} })
const { requestSlidePicture, loadPictureDeck, cachedSlidePicture } = await import('../src/slidePictures')
const { dispatchSignalDirect } = await import('../src/useYjsSync')
const deck = (identity: string): PictureDeck => ({ identity, url: '/docs/lesson/deck.html', sourceRevision: 'source-a',
  width: 1290, height: 1000, verify: async () => {},
  slides: [0, 1].map(index => ({ index, id: `s${index}`, title: `Slide ${index}`, indexh: index, indexv: 0, library: false, sourceLine: 1 })) })
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
const pictureFrame = (slideId: string, width = 480): LinearFrame => ({ slideId, pngBase64: 'cGljdHVyZQ==',
  clip: { x: 0, y: 0, width, height: width / 2 }, sourceBoxes: [], slideIndex: 1, indexh: 0, indexv: 0,
  frame: 1, totalFrames: 1, blocks: [], warnings: [], figures: [], pictures: [], visibleTextFragments: [],
  figureFragmentText: [], boldText: [], ruleEvidenceComplete: true, overflowXPx: 0, slideBox: null })
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

test('Pictures preserves its original capture URL, deck identity and delivered path', async () => {
  const originalUrl = '/docs/lesson/deck.html?_tldaLibrary=1&scrollProgress=auto#s0'
  let verified = 0
  const source = Object.freeze({ ...deck('capture-url'), url: originalUrl, verify: async () => { verified++ } })
  captureFrames = async (opts, url) => {
    assert.equal(url, originalUrl)
    const capture = new URL(url, window.location.href)
    assert.equal(capture.searchParams.get('scrollProgress'), 'auto')
    assert.equal(capture.searchParams.get('_tldaLibrary'), '1')
    assert.equal(capture.pathname, '/docs/lesson/deck.html')
    assert.equal(capture.hash, '#s0')
    assert.equal(opts.captureFinalFrame, true)
    assert.equal(opts.includeDiagnostics, false)
    assert.equal(opts.captureSlidePngs?.sourceBoxes, true)
    const frame = pictureFrame('s0', 640)
    await opts.onFrame?.(frame)
    return { frames: [frame] }
  }
  const request = requestSlidePicture(source, 's0', 640)
  try {
    const picture = await request.promise
    assert.equal(source.url, originalUrl)
    assert.equal(source.identity, 'capture-url')
    assert.equal(verified, 1)
    assert.equal(picture.documentPath, '/docs/lesson/deck.html')
    assert.equal(picture.sourceRevision, source.sourceRevision)
    assert.equal(JSON.parse(picture.key)[0], source.identity)
    assert.equal(JSON.parse(picture.key).at(-1), 23)
    assert.equal(cachedSlidePicture(picture.documentPath, 's0'), picture)
  } finally { request.release(); captureFrames = undefined; await flush() }
})

test('a collector failure rejects its batch and releases the runner for the next deck', async () => {
  const failure = new Error('capture failed')
  captureFrames = async (opts, url) => {
    if (url === '/docs/failure/deck.html') throw failure
    const frame = pictureFrame('s0')
    await opts.onFrame?.(frame)
    return { frames: [frame] }
  }
  const failed = requestSlidePicture({ ...deck('failed-capture'), url: '/docs/failure/deck.html' }, 's0', 480)
  const rejected = assert.rejects(failed.promise, error => error === failure)
  const next = requestSlidePicture(deck('after-failed-capture'), 's0', 480)
  try {
    await rejected
    assert.equal((await next.promise).slideId, 's0')
    await flush()
    assert.equal(running, 0)
  } finally { failed.release(); next.release(); captureFrames = undefined; await flush() }
})

test('the Pictures caller opts out of diagnostics and retains raster source boxes after verification', async () => {
  const frame = pictureFrame('s0', 640)
  frame.ruleEvidenceComplete = false
  frame.overflowXPx = null
  frame.sourceBoxes = [{ file: 'deck.qmd', line: 12, endLine: 14, kind: 'figure', left: 0, top: 0, width: 1, height: 0.5 }]
  let verified = false
  captureFrames = async opts => {
    assert.equal(opts.includeDiagnostics, false)
    assert.equal(opts.captureSlidePngs?.sourceBoxes, true)
    await opts.onFrame?.(frame)
    return { frames: [frame] }
  }
  const source = { ...deck('no-diagnostics'), verify: async () => { verified = true } }
  const request = requestSlidePicture(source, 's0', 640)
  try {
    const picture = await request.promise
    assert.equal(verified, true)
    assert.equal(picture.src, `data:image/png;base64,${frame.pngBase64}`)
    assert.deepEqual(picture.sourceBoxes, frame.sourceBoxes)
  } finally { request.release(); captureFrames = undefined; await flush() }
})

test('a verified picture reaches its consumer while the next frame is held, and survives a later capture failure', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://example.test/' })
  const previous = { window: globalThis.window, document: globalThis.document, ResizeObserver: globalThis.ResizeObserver,
    IntersectionObserver: globalThis.IntersectionObserver, IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT') }
  class ResizeObserver { constructor(private notify: () => void) {} observe() { this.notify() } disconnect() {} }
  class IntersectionObserver { constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {} observe() { this.notify([{ isIntersecting: true }]) } disconnect() {} }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, ResizeObserver, IntersectionObserver, IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  } })
  const { SlidePicture } = await import('../src/SlidePicture')
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 240 } as DOMRect)
  const element = dom.window.document.getElementById('root')!, root = createRoot(element)
  const later = deferred(), verified = deferred()
  const firstFrame = pictureFrame('s0')
  captureFrames = async opts => {
    await opts.onFrame?.(firstFrame)
    await later.promise
    throw new Error('second frame failed')
  }
  const source = { ...deck('progressive'), url: '/docs/progressive/deck.html' }
  let checks = 0
  source.verify = async () => { checks++; await verified.promise }
  const first = requestSlidePicture(source, 's0', 480), second = requestSlidePicture(source, 's1', 480)
  let displayed: unknown
  const consumer = first.promise.then(picture => { displayed = picture })
  const secondFailure = assert.rejects(second.promise, /second frame failed/)
  try {
    await act(async () => { root.render(<SlidePicture project="progressive" file="deck.qmd" slideId="s0" deck={source} />); await flush() })
    assert.equal(displayed, undefined, 'no picture is delivered before verification')
    assert.equal(element.querySelector('img'), null)
    await act(async () => { verified.resolve(); await flush() })
    assert.equal(checks, 1)
    assert.ok(displayed, 'completed first frame reaches its consumer before the second frame finishes')
    assert.equal(element.querySelector('img')?.getAttribute('data-picture-current'), 'true', 'the real SlidePicture consumer displays the first verified result')
    assert.equal(running, 1, 'the same runner still owns the unfinished batch')
    later.resolve(); await secondFailure; await consumer; await flush()
    assert.equal(cachedSlidePicture(source.url, 's0'), displayed, 'later failure retains the verified picture')
    assert.equal(running, 0)
  } finally {
    await act(async () => { root.unmount() })
    verified.resolve(); later.resolve(); first.release(); second.release(); captureFrames = undefined
    await Promise.allSettled([consumer, secondFailure]); await flush()
    Object.assign(globalThis, previous); dom.window.close()
  }
})

test('a build mismatch refuses the completed picture and all unfinished work', async () => {
  captureFrames = async opts => { await opts.onFrame?.(pictureFrame('s0')); return { frames: [pictureFrame('s0')] } }
  const source = { ...deck('mismatch'), url: '/docs/mismatch/deck.html', verify: async () => { throw new Error('build changed') } }
  const first = requestSlidePicture(source, 's0', 480), second = requestSlidePicture(source, 's1', 480)
  try {
    await Promise.all([assert.rejects(first.promise, /build changed/), assert.rejects(second.promise, /build changed/)])
    assert.equal(cachedSlidePicture(source.url, 's0'), null)
  } finally { first.release(); second.release(); captureFrames = undefined; await flush() }
})

test('releasing one consumer during verification refuses its picture without cancelling its neighbour', async () => {
  const verification = deferred()
  captureFrames = async opts => { const frames = [pictureFrame('s0'), pictureFrame('s1')]; for (const frame of frames) await opts.onFrame?.(frame); return { frames } }
  const source = { ...deck('released'), url: '/docs/released/deck.html', verify: () => verification.promise }
  const first = requestSlidePicture(source, 's0', 480), second = requestSlidePicture(source, 's1', 480)
  const cancelled = assert.rejects(first.promise, /no longer visible/)
  try {
    await flush(); first.release(); verification.resolve()
    await cancelled; assert.equal((await second.promise).slideId, 's1')
    assert.equal(cachedSlidePicture(source.url, 's0'), null)
    assert.ok(cachedSlidePicture(source.url, 's1'))
  } finally { verification.resolve(); first.release(); second.release(); captureFrames = undefined; await flush() }
})

test('a released picture can reenter while its neighbour still owns the active batch', async () => {
  const verification = deferred(), neighbour = deferred()
  const batches: string[][] = []
  let firstSignal: AbortSignal | undefined
  captureFrames = async opts => {
    const slides = opts.captureSlideMap!.map(slide => slide.id)
    batches.push(slides)
    if (batches.length === 1) firstSignal = opts.signal
    const frames = slides.map(id => pictureFrame(id))
    for (const frame of frames) {
      if (frame.slideId === 's1') await neighbour.promise
      await opts.onFrame?.(frame)
    }
    return { frames }
  }
  const source = { ...deck('partial-reentry'), url: '/docs/partial-reentry/deck.html', verify: () => verification.promise }
  const first = requestSlidePicture(source, 's0', 480), second = requestSlidePicture(source, 's1', 480)
  const cancelled = assert.rejects(first.promise, /no longer visible/)
  let replacement: ReturnType<typeof requestSlidePicture> | undefined
  try {
    await flush(); first.release(); verification.resolve(); await cancelled
    replacement = requestSlidePicture(source, 's0', 480)
    // Handle either result during cleanup too, so the old-source control fails
    // at the ownership assertion rather than as an unhandled rejection.
    void replacement.promise.catch(() => {})
    assert.notEqual(replacement.promise, first.promise, 'reentry must not inherit the settled rejection')
    await flush()
    assert.deepEqual(batches, [['s0', 's1']], 'replacement waits for the existing batch')
    assert.equal(running, 1)
    assert.equal(firstSignal?.aborted, false, 'the visible neighbour keeps its runner')
    neighbour.resolve()
    assert.equal((await second.promise).slideId, 's1')
    const picture = await replacement.promise
    assert.equal(cachedSlidePicture(source.url, 's0'), picture)
    assert.deepEqual(batches, [['s0', 's1'], ['s0']], 'old-batch cleanup preserves the new waiting job')
    assert.equal(maximum, 1)
  } finally {
    verification.resolve(); neighbour.resolve(); first.release(); second.release(); replacement?.release()
    await Promise.allSettled([cancelled, second.promise, ...(replacement ? [replacement.promise] : [])])
    await flush(); captureFrames = undefined
  }
})

test('a new request keeps ownership when an aborted runner finishes verification', async () => {
  const verification = deferred()
  captureFrames = async opts => { const frame = pictureFrame('s0'); await opts.onFrame?.(frame); return { frames: [frame] } }
  const source = { ...deck('reacquired'), url: '/docs/reacquired/deck.html', verify: () => verification.promise }
  const old = requestSlidePicture(source, 's0', 480)
  const cancelled = assert.rejects(old.promise, /cancelled/)
  await flush(); old.release()
  const replacement = requestSlidePicture(source, 's0', 480)
  try {
    assert.notEqual(old.promise, replacement.promise)
    verification.resolve(); await cancelled
    const picture = await replacement.promise
    assert.equal(cachedSlidePicture(source.url, 's0'), picture)
    assert.equal(maximum, 1)
  } finally { verification.resolve(); old.release(); replacement.release(); captureFrames = undefined; await flush() }
})

test('visible requests deduplicate, batch, serialize, cache, and cancel their one-shot runner', async () => {
  captures = 0
  const a = requestSlidePicture(deck('a'), 's0', 480)
  const duplicate = requestSlidePicture(deck('a'), 's0', 480)
  const neighbour = requestSlidePicture(deck('a'), 's1', 480)
  const b = requestSlidePicture(deck('b'), 's0', 960)
  assert.equal(a.promise, duplicate.promise)
  await flush()
  assert.equal(captures, 1)
  finish!()
  const [first, second] = await Promise.all([a.promise, neighbour.promise])
  assert.equal(first.width, 480)
  assert.notEqual(first.key, second.key)
  assert.equal(cachedSlidePicture('/docs/lesson/deck.html', 's0'), first,
    'the viewer can show an existing tile picture before its larger capture finishes')
  await flush()
  assert.equal(captures, 2)
  finish!()
  assert.equal((await b.promise).width, 960, 'viewer size has its own picture geometry')
  const warm = requestSlidePicture(deck('a'), 's0', 480)
  assert.equal(await warm.promise, first)
  assert.equal(captures, 2, 'warm picture makes no frame')
  const cancel = requestSlidePicture(deck('cancel'), 's0', 480)
  const rejection = assert.rejects(cancel.promise, /cancelled/)
  await flush()
  cancel.release()
  await rejection
  await flush()
  assert.equal(running, 0)
  assert.equal(maximum, 1)
  for (const r of [a, duplicate, neighbour, b, warm]) r.release()
})

test('published build identity invalidates identical HTML after an asset-only build', async () => {
  const dom = new JSDOM('<!doctype html>')
  const previous = { fetch: globalThis.fetch, DOMParser: globalThis.DOMParser }
  Object.assign(globalThis, { DOMParser: dom.window.DOMParser })
  if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  let buildId = 'asset-a'
  globalThis.fetch = async input => String(input).endsWith('page-info.json')
    ? Response.json([{ file: 'deck.html', build: { buildId, sourceRevision: 'unchanged-source' }, slides: [{ id: 's0', sourceLine: 12 }] }])
    : new Response('<div class="reveal"><div class="slides"><section id="s0"><h2>Unchanged</h2></section></div></div>')
  try {
    const first = await loadPictureDeck('/docs/identity/deck.html', 0)
    assert.equal(await loadPictureDeck('/docs/identity/deck.html', 0), first, 'unchanged consumers retain the shared document read')
    buildId = 'asset-b'
    dispatchSignalDirect('signal:build-progress', { phase: 'hot', timestamp: Date.now() })
    const second = await loadPictureDeck('/docs/identity/deck.html', 0)
    assert.equal(first.sourceRevision, second.sourceRevision)
    assert.notEqual(first.identity, second.identity)
    await assert.rejects(first.verify(), /rebuilt during picture capture/)
    await second.verify()
  } finally { Object.assign(globalThis, previous); dom.window.close() }
})

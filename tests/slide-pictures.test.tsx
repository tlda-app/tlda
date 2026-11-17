import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { webcrypto } from 'node:crypto'
import type { PictureDeck } from '../src/slidePictures'
import type { collectDeckLinear } from '../src/linearizeDeckExport'

let finish: (() => void) | undefined
let running = 0, maximum = 0, captures = 0
const capturedSchemes: Array<boolean | undefined> = []
Object.assign(globalThis, { pictureCapture: async (_url: string, opts: NonNullable<Parameters<typeof collectDeckLinear>[1]>) => {
  captures++; running++; maximum = Math.max(maximum, running)
  capturedSchemes.push(opts.dark)
  try {
    await new Promise<void>((resolve, reject) => {
      finish = resolve
      opts.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
    return { frames: opts.captureSlideMap!.map(slide => ({ slideId: slide.id, pngBase64: 'cGljdHVyZQ==',
      clip: { width: opts.captureSlidePngs!.pixelWidth, height: opts.captureSlidePngs!.pixelWidth! / 2 }, sourceBoxes: [] })) }
  } finally { running-- }
} })
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/linearizeDeckExport.ts')) return { shortCircuit: true, format: 'module',
    source: 'export const WALK_VERSION = 19; export const viewerGround = () => undefined; export const collectDeckLinear = (...args) => globalThis.pictureCapture(...args)' }
  return next(url, context)
} })
const { requestSlidePicture, loadPictureDeck, cachedSlidePicture } = await import('../src/slidePictures')
const { dispatchSignalDirect } = await import('../src/useYjsSync')
const deck = (identity: string): PictureDeck => ({ identity, url: '/docs/lesson/deck.html', sourceRevision: 'source-a',
  width: 1290, height: 1000, verify: async () => {},
  slides: [0, 1].map(index => ({ index, id: `s${index}`, title: `Slide ${index}`, indexh: index, indexv: 0, library: false, sourceLine: 1 })) })
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }

test('visible requests deduplicate, batch, serialize, cache, and cancel their one-shot runner', async () => {
  const a = requestSlidePicture(deck('a'), 's0', 480, false)
  const duplicate = requestSlidePicture(deck('a'), 's0', 480, false)
  const neighbour = requestSlidePicture(deck('a'), 's1', 480, false)
  const b = requestSlidePicture(deck('b'), 's0', 960, false)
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
  const warm = requestSlidePicture(deck('a'), 's0', 480, false)
  assert.equal(await warm.promise, first)
  assert.equal(captures, 2, 'warm picture makes no frame')
  const cancel = requestSlidePicture(deck('cancel'), 's0', 480, false)
  const rejection = assert.rejects(cancel.promise, /cancelled/)
  await flush()
  cancel.release()
  await rejection
  await flush()
  assert.equal(running, 0)
  assert.equal(maximum, 1)
  for (const r of [a, duplicate, neighbour, b, warm]) r.release()
})

test('opposite schemes never share a current picture or a capture batch', async () => {
  const start = capturedSchemes.length
  const light = requestSlidePicture(deck('scheme'), 's0', 480, false)
  const dark = requestSlidePicture(deck('scheme'), 's0', 480, true)
  assert.notEqual(light.key, dark.key)
  assert.notEqual(light.promise, dark.promise)
  await flush()
  finish!()
  const lightResult = await light.promise
  await flush()
  finish!()
  const darkResult = await dark.promise
  assert.notEqual(lightResult.key, darkResult.key)
  assert.deepEqual(capturedSchemes.slice(start), [false, true])
  const warm = requestSlidePicture(deck('scheme'), 's0', 480, false)
  assert.equal(await warm.promise, lightResult, 'returning to a cached matching scheme needs no frame')
  for (const request of [light, dark, warm]) request.release()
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

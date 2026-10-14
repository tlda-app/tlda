import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDeckLinear } from '../src/linearizeDeckExport'

async function run(options: Parameters<typeof collectDeckLinear>[1], stalled = 1) {
  const priorWindow = globalThis.window
  const priorDocument = globalThis.document
  const listeners = new Set<(e: unknown) => void>()
  const calls: Array<{ type: string; slide: number; frame: number }> = []
  let slide = 0
  let frame = 0
  const emit = (data: unknown) => queueMicrotask(() => {
    for (const fn of [...listeners]) fn({ source: clone, data })
  })
  const clone = { postMessage(msg: { type: string; indexh?: number; current?: number; requestId?: string }) {
    if (msg.type === 'tlda-slide-goto') slide = msg.indexh!
    if (msg.type === 'tlda-fragment-goto') frame = msg.current!
    if (msg.type === 'tlda-fragment-next') frame++
    calls.push({ type: msg.type, slide, frame })
    if (slide === stalled) return // No reply: this slide genuinely stalls.
    if (msg.type === 'tlda-measure-rendered-lines') emit({ type: 'tlda-rendered-lines', requestId: msg.requestId,
      measurement: { blocks: [{ tag: 'p', id: null, text: `s${slide}f${frame}`, lines: [`s${slide}f${frame}`] }] } })
    else if (msg.type === 'tlda-serialize-figures') emit({ type: 'tlda-figures', requestId: msg.requestId, figures: [] })
    else emit({ type: 'tlda-fragment-state', current: frame, total: 3, slideBox: { x: 0, y: 0, w: 100, h: 100 } })
  } }
  const parent = { location: { href: 'https://example.test/', search: '' }, __tldaLinearizeFrames: [] as Array<{ key: number }>, __tldaLinearizeRelease: 0,
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: unknown) => void) => listeners.delete(fn) }
  const fakeFrame = { style: {}, setAttribute() {}, contentWindow: clone, remove() {} }
  Object.assign(globalThis, { window: parent, document: { createElement: () => fakeFrame, body: { appendChild() {} } } })
  const release = setInterval(() => { parent.__tldaLinearizeRelease = parent.__tldaLinearizeFrames.at(-1)?.key || 0 }, 1)
  try {
    const job = collectDeckLinear('https://example.test/deck.html', options)
    emit({ type: 'tlda-deck-extent', slides: [0, 1].map(i => ({ index: i, indexh: i, indexv: 0, id: `s${i}`, contentHeight: 500 })) })
    return { linear: await job, calls }
  } finally {
    clearInterval(release)
    Object.assign(globalThis, { window: priorWindow, document: priorDocument })
  }
}

test('selected states skip a stalled unrequested slide and all unrequested measurements', async t => {
  const before = performance.now()
  const { linear, calls } = await run({ captureHold: true, captureSlides: [1], captureFrames: [2, 3] })
  assert.deepEqual(linear.frames.map(f => [f.slideIndex, f.frame]), [[1, 2], [1, 3]])
  assert.ok(calls.every(c => c.slide === 0))
  assert.equal(calls.filter(c => c.type === 'tlda-serialize-figures').length, 0)
  assert.deepEqual(calls.filter(c => c.type === 'tlda-measure-rendered-lines').map(c => c.frame), [1, 1, 2, 2])
  assert.equal(calls.filter(c => c.type === 'tlda-fragment-next').length, 2, 'native fragment order is preserved')
  t.diagnostic(`selected capture ${(performance.now() - before).toFixed(2)}ms; unrequested slide has no response`)
})

test('requested stalled slide stays an error (positive control)', async () => {
  await assert.rejects(run({ captureHold: true, captureSlides: [2] }), /slide-goto at slide 2.*timed out/)
})

test('full export still measures and serializes every slide and fragment', async () => {
  const { linear, calls } = await run({ captureSlides: [1], captureFrames: [1] }, -1)
  assert.equal(linear.frames.length, 8)
  assert.equal(calls.filter(c => c.type === 'tlda-serialize-figures').length, 8)
  assert.equal(calls.filter(c => c.type === 'tlda-measure-rendered-lines').length, 8)
})

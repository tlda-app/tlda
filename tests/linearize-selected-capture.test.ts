import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDeckLinear } from '../src/linearizeDeckExport'

async function run(
  options: Parameters<typeof collectDeckLinear>[1],
  stalled = 1,
  staleReports = false,
  tall = false,
  runtimeSlides = [0, 1].map(i => ({ index: i, indexh: i, indexv: 0, id: `s${i}`, contentHeight: 500 })),
  releaseEveryMs = 1,
  navigationDelay: { type: string; ms: number } | null = null,
) {
  const priorWindow = globalThis.window
  const priorDocument = globalThis.document
  const priorRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = callback => { queueMicrotask(() => callback(0)); return 1 }
  const listeners = new Set<(e: unknown) => void>()
  const calls: Array<{ type: string; slide: number; frame: number; indexh?: number; indexv?: number }> = []
  let slide = 0
  let frame = 0
  const emit = (data: unknown) => queueMicrotask(() => {
    for (const fn of [...listeners]) fn({ source: clone, data })
  })
  const clone = { postMessage(msg: { type: string; indexh?: number; indexv?: number; current?: number; requestId?: string }) {
    if (msg.type === 'tlda-slide-goto') slide = msg.indexh!
    if (msg.type === 'tlda-fragment-goto') frame = msg.current!
    if (msg.type === 'tlda-fragment-next') frame++
    calls.push({ type: msg.type, slide, frame, indexh: msg.indexh, indexv: msg.indexv })
    if (slide === stalled) return // No reply: this slide genuinely stalls.
    if (msg.type === 'tlda-measure-rendered-lines') emit({ type: 'tlda-rendered-lines', requestId: msg.requestId,
      measurement: { blocks: [{ tag: 'p', id: null, text: `s${slide}f${frame}`, lines: [`s${slide}f${frame}`] }] } })
    else if (msg.type === 'tlda-serialize-figures') emit({ type: 'tlda-figures', requestId: msg.requestId, figures: [] })
    else {
      if (staleReports) emit({ type: 'tlda-fragment-state', indexh: 0, indexv: 0, current: 0, total: 0 })
      const reply = () => emit({ type: 'tlda-fragment-state', requestId: msg.requestId, indexh: msg.indexh, indexv: msg.indexv,
        current: frame, total: 3, slideBox: { x: 0, y: tall ? (parseFloat(fakeFrame.style.height || '1000') - 1000) / 2 : 0, w: 100, h: tall ? 1400 : 100,
          ...(tall ? { authoredHeight: 980, offsetHeight: 1000, scrollHeight: 1428 + frame } : {}) } })
      if (navigationDelay?.type === msg.type) setTimeout(reply, navigationDelay.ms)
      else reply()
    }
  } }
  const parent = { location: { href: 'https://example.test/', search: '' }, __tldaLinearizeFrames: [] as Array<{ key: number }>, __tldaLinearizeRelease: 0,
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: unknown) => void) => listeners.delete(fn) }
  const fakeFrame = { style: {} as { height?: string }, setAttribute() {}, contentWindow: clone, remove() {} }
  Object.assign(globalThis, { window: parent, document: { createElement: () => fakeFrame, body: { appendChild() {} } } })
  const release = setInterval(() => { parent.__tldaLinearizeRelease = parent.__tldaLinearizeFrames.at(-1)?.key || 0 }, releaseEveryMs)
  try {
    const job = collectDeckLinear('https://example.test/deck.html', options)
    emit({ type: 'tlda-deck-extent', slides: runtimeSlides })
    return { linear: await job, calls, captures: parent.__tldaLinearizeFrames as Array<{ key: number; fragmentResetElapsedMs?: number; cloneH: number; slideBox: { y: number; h: number; authoredHeight?: number; offsetHeight?: number; scrollHeight?: number } }> }
  } finally {
    clearInterval(release)
    Object.assign(globalThis, { window: priorWindow, document: priorDocument, requestAnimationFrame: priorRaf })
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

test('a slow capture keeps the addressed frame held until the invoker releases it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let holding = false
  let settled = false
  let failure: unknown
  const job = run({
    captureHold: true, captureSlides: [1], captureFrames: [1],
    onStage: stage => { if (stage.stage === 'capture-release' && stage.state === 'running') holding = true },
  }, -1, false, false, undefined, 45_000).then(result => {
    settled = true
    return result
  }, error => {
    settled = true
    failure = error
    return null
  })
  const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve() }
  try {
    await flush()
    assert.equal(holding, true, 'the real walk reached the capture hold')
    t.mock.timers.tick(31_000)
    await flush()
    assert.equal(settled, false, `capture ended before release: ${failure}`)
    t.mock.timers.tick(14_000)
    t.mock.timers.tick(100)
    await flush()
    const result = await job
    assert.equal(failure, undefined)
    assert.equal(result?.linear.frames.length, 1)
    assert.equal(result?.calls.filter(call => call.type === 'tlda-fragment-next').length, 0)
    assert.equal(result?.calls.filter(call => call.type === 'tlda-measure-rendered-lines').length, 2,
      'the settled sidecar is still measured only after release')
  } finally {
    t.mock.timers.reset()
  }
})

const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve() }

test('capture waits for a late matching reset and records its duration on every captured frame', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let settled = false
  let failure: unknown
  const job = run({ captureHold: true, captureSlides: [1], captureFrames: [1, 2] },
    -1, true, false, undefined, 100, { type: 'tlda-fragment-goto', ms: 45_000 })
    .then(result => { settled = true; return result }, error => { settled = true; failure = error; return null })
  try {
    await flush()
    now = 30_000
    t.mock.timers.tick(30_000)
    await flush()
    assert.equal(settled, false, `a stale report or the old deadline ended the walk: ${failure}`)
    now = 45_000
    t.mock.timers.tick(15_000)
    await flush()
    for (let i = 0; i < 3; i++) { t.mock.timers.tick(100); await flush() }
    const result = await job
    assert.equal(failure, undefined)
    assert.deepEqual(result?.linear.frames.map(f => f.fragmentResetElapsedMs), [45_000, 45_000])
    assert.deepEqual(result?.captures.map(f => f.fragmentResetElapsedMs), [45_000, 45_000])
    assert.deepEqual(result?.linear.frames.map(f => f.frame), [1, 2])
  } finally {
    t.mock.timers.reset()
  }
})

test('a missing capture reply still fails at the finite bound (positive control)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const rejected = assert.rejects(run({ captureHold: true, captureSlides: [2] }), /slide-goto at slide 2.*timed out/)
  await flush()
  t.mock.timers.tick(60_001)
  await rejected
  t.mock.timers.reset()
})

test('non-capture export keeps its existing reset deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const rejected = assert.rejects(run({}, -1, false, false, undefined, 100,
    { type: 'tlda-fragment-goto', ms: 45_000 }), /fragment-reset at slide 1.*timed out/)
  await flush()
  t.mock.timers.tick(10_001)
  await rejected
  t.mock.timers.reset()
})

test('native capture selects and labels by Reveal address when runtime page ordinals differ', async () => {
  const runtimeSlides = [
    { index: 0, indexh: 0, indexv: 0, id: 'title', contentHeight: 500 },
    { index: 1, indexh: 1, indexv: 0, id: 'hidden-macro', contentHeight: 500 },
    { index: 2, indexh: 2, indexv: 0, id: 'potential-outcomes', contentHeight: 500 },
    { index: 3, indexh: 2, indexv: 1, id: 'survey-vs.-experiment', contentHeight: 500 },
  ]
  const { linear, calls } = await run({
    captureHold: true,
    captureSlides: [3],
    captureSlideMap: [{ slideIndex: 3, indexh: 2, indexv: 1, id: 'survey-vs.-experiment' }],
  }, -1, false, false, runtimeSlides)
  assert.deepEqual(linear.frames.map(f => [f.slideIndex, f.indexh, f.indexv, f.slideId]), Array.from(
    { length: 4 },
    () => [3, 2, 1, 'survey-vs.-experiment'],
  ))
  assert.deepEqual(calls.filter(c => c.type === 'tlda-slide-goto').map(c => [c.indexh, c.indexv]), [[2, 1]])
})

test('native capture refuses a slide address whose id changed', async () => {
  const runtimeSlides = [
    { index: 0, indexh: 2, indexv: 1, id: 'different-slide', contentHeight: 500 },
  ]
  await assert.rejects(run({
    captureHold: true,
    captureSlides: [3],
    captureSlideMap: [{ slideIndex: 3, indexh: 2, indexv: 1, id: 'survey-vs.-experiment' }],
  }, -1, false, false, runtimeSlides), /clone reported "different-slide"/)
})

test('unsolicited fragment reports cannot complete an addressed navigation command', async () => {
  const { linear } = await run({ captureHold: true, captureSlides: [2], captureFrames: [1, 2] }, -1, true)
  assert.deepEqual(linear.frames.map(f => [f.slideIndex, f.frame, f.totalFrames]), [[2, 1, 4], [2, 2, 4]])
  assert.equal(linear.frames[1].blocks[0].text, 's1f1')
})

test('full export still measures and serializes every slide and fragment', async () => {
  const { linear, calls } = await run({ captureSlides: [1], captureFrames: [1] }, -1)
  assert.equal(linear.frames.length, 8)
  assert.equal(calls.filter(c => c.type === 'tlda-serialize-figures').length, 8)
  assert.equal(calls.filter(c => c.type === 'tlda-measure-rendered-lines').length, 8)
})

test('late picture growth is captured whole without changing the selected fragment', async () => {
  const { linear, captures, calls } = await run({ captureHold: true, captureSlides: [1], captureFrames: [2] }, -1, false, true)
  assert.deepEqual(linear.frames.map(f => [f.slideIndex, f.frame]), [[1, 2]])
  assert.equal(linear.frames[0].blocks[0].text, 's0f1', 'measurement observes the selected fragment after resize')
  assert.equal(captures.length, 1)
  assert.equal(captures[0].slideBox.h, 1400)
  for (const box of [linear.frames[0].slideBox!, captures[0].slideBox]) {
    assert.equal(box.authoredHeight, 980, 'retain the section height before capture expansion')
    assert.equal(box.offsetHeight, 1000)
    assert.equal(box.scrollHeight, 1429, 'retain geometry from the addressed frame after resize')
  }
  assert.ok(captures[0].slideBox.y + captures[0].slideBox.h <= captures[0].cloneH, 'the content bottom fits the resized clone')
  assert.equal(calls.filter(c => c.type === 'tlda-fragment-next').length, 1)
})

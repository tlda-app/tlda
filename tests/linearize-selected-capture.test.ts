import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDeckLinear, linearizeCloneUrl, runViewerDeckCaptureRequest, WALK_VERSION } from '../src/linearizeDeckExport'

test('clone URLs preserve native scroll progress defaults and explicit configuration', () => {
  assert.equal(WALK_VERSION, 25)
  const previous = globalThis.window
  Object.assign(globalThis, { window: { location: { href: 'https://example.test/' } } })
  try {
    for (const capture of [false, true]) {
      const url = new URL(linearizeCloneUrl('/docs/lesson/deck.html?_tldaLibrary=1', 'clone', capture))
      assert.equal(url.searchParams.has('scrollProgress'), false)
      assert.equal(url.searchParams.get('view'), 'scroll')
      assert.equal(url.searchParams.get('_tldaShape'), 'clone')
      assert.equal(url.searchParams.get('_tldaCapture'), capture ? '1' : null)
      const explicit = new URL(linearizeCloneUrl('/docs/lesson/deck.html?scrollProgress=true', 'clone', capture))
      assert.equal(explicit.searchParams.get('scrollProgress'), 'true')
    }
    const picture = new URL(linearizeCloneUrl('/docs/lesson/deck.html?_tldaLibrary=1&scrollProgress=false#s0', 'picture', true))
    assert.equal(picture.searchParams.get('scrollProgress'), 'false')
    assert.equal(picture.searchParams.get('_tldaLibrary'), '1')
    assert.equal(picture.searchParams.get('_tldaCapture'), '1')
    assert.equal(picture.hash, '#s0')
  } finally { Object.assign(globalThis, { window: previous }) }
})

async function run(
  options: Parameters<typeof collectDeckLinear>[1],
  stalled = 1,
  staleReports = false,
  tall = false,
  runtimeSlides = [0, 1].map(i => ({ index: i, indexh: i, indexv: 0, id: `s${i}`, contentHeight: 500 })),
  releaseEveryMs = 1,
  navigationDelay: { type: string; ms: number } | null = null,
  onMeasure?: (count: number) => string,
  alterReply?: (data: Record<string, unknown>) => Record<string, unknown>,
) {
  const priorWindow = globalThis.window
  const priorDocument = globalThis.document
  const priorRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = callback => { queueMicrotask(() => callback(0)); return 1 }
  const listeners = new Set<(e: unknown) => void>()
  const calls: Array<{ type: string; slide: number; frame: number; indexh?: number; indexv?: number; includeDiagnostics?: boolean; expectedState?: unknown }> = []
  let slide = 0
  let frame = 0
  let measurements = 0
  const emit = (data: unknown) => queueMicrotask(() => {
    for (const fn of [...listeners]) fn({ source: clone, data: alterReply ? alterReply(data as Record<string, unknown>) : data })
  })
  const clone = { postMessage(msg: { type: string; indexh?: number; indexv?: number; current?: number; requestId?: string; includeDiagnostics?: boolean; expectedState?: unknown }) {
    if (msg.type === 'tlda-read-panel-tabs') { emit({ type: 'tlda-panel-tabs', requestId: msg.requestId, defaults: [], extra: [] }); return }
    if (msg.type === 'tlda-slide-goto') slide = msg.indexh!
    if (msg.type === 'tlda-fragment-goto') frame = msg.current!
    if (msg.type === 'tlda-fragment-next') frame++
    calls.push({ type: msg.type, slide, frame, indexh: msg.indexh, indexv: msg.indexv, includeDiagnostics: msg.includeDiagnostics, expectedState: msg.expectedState })
    if (slide === stalled) return // No reply: this slide genuinely stalls.
    if (msg.type === 'tlda-measure-rendered-lines') emit({ type: 'tlda-rendered-lines', requestId: msg.requestId,
      measurement: msg.includeDiagnostics === false ? null
        : { blocks: [{ tag: 'p', id: null, text: onMeasure?.(++measurements) ?? `s${slide}f${frame}`, lines: [`s${slide}f${frame}`] }] } })
    else if (msg.type === 'tlda-serialize-figures') emit({ type: 'tlda-figures', requestId: msg.requestId, figures: [] })
    else if (msg.type === 'tlda-raster-slide') {
      emit({ type: 'tlda-slide-png', requestId: msg.requestId, ok: true,
      pngBase64: 'cGljdHVyZQ==', clip: { x: 0, y: 0, width: 640, height: 320 },
      copiedState: { slideId: runtimeSlides.find(s => s.indexh === slide)!.id, indexh: slide, indexv: 0, current: frame, total: 3 },
      sourceBoxes: [{ file: 'deck.qmd', line: 12, endLine: 14, kind: 'figure', left: 0, top: 0, width: 1, height: 0.5 }] })
    }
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
  Object.assign(globalThis, {
    window: parent,
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      createElement: () => fakeFrame,
      body: { appendChild() {} },
    },
  })
  const release = setInterval(() => { parent.__tldaLinearizeRelease = parent.__tldaLinearizeFrames.at(-1)?.key || 0 }, releaseEveryMs)
  try {
    const job = collectDeckLinear('https://example.test/deck.html', options)
    emit({ type: 'tlda-deck-extent', slides: runtimeSlides })
    return { linear: await job, calls, captures: parent.__tldaLinearizeFrames as Array<{ key: number; fragmentResetElapsedMs?: number; cloneH: number; slideBox: { y: number; h: number; authoredHeight?: number; offsetHeight?: number; scrollHeight?: number } }> }
  } finally {
    clearInterval(release)
    assert.equal(listeners.size, 0, 'capture wait listeners are removed on completion or cancellation')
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

test('MCP hold and viewer captures include non-default tabs; Pictures keeps its ordinary final frame', async () => {
  const tabsReply = (data: Record<string, unknown>) => data.type === 'tlda-panel-tabs'
    ? { ...data, defaults: ['exercise'], extra: [{ pane: 'proof', label: 'Proof' }] } : data
  for (const options of [{ captureHold: true }, { capturePanelTabs: true, captureSlidePngs: { pixelWidth: 640 } }]) {
    const { linear } = await run({ ...options, captureSlides: [1] }, 1, false, false, undefined, 1, null, undefined, tabsReply)
    assert.deepEqual(linear.frames.map(frame => [frame.frame, frame.tabPane || null]), [[1, null], [2, null], [3, null], [4, null], [4, 'proof']])
    assert.equal(linear.frames.at(-1)?.tabLabel, 'Proof')
    assert.ok(linear.frames.every(frame => frame.blocks.length), 'each tab gets its own rendered measurement')
  }
  const { linear } = await run({ captureFinalFrame: true, captureSlidePngs: { pixelWidth: 640 }, captureSlides: [1], includeDiagnostics: false }, 1, false, false, undefined, 1, null, undefined, tabsReply)
  assert.deepEqual(linear.frames.map(frame => [frame.frame, frame.tabPane || null]), [[4, null]])
})

test('slide pictures capture only the final fragment state through the existing walk', async () => {
  const { linear, calls } = await run({ captureHold: true, captureSlides: [1], captureFinalFrame: true })
  assert.deepEqual(linear.frames.map(f => [f.slideIndex, f.frame, f.totalFrames]), [[1, 4, 4]])
  assert.equal(linear.frames[0].blocks[0].text, 's0f3')
  assert.ok(calls.every(c => c.slide === 0), 'unrequested slides are never visited')
  assert.deepEqual(calls.filter(c => c.type === 'tlda-measure-rendered-lines').map(c => c.frame), [3, 3])
  assert.equal(calls.filter(c => c.type === 'tlda-fragment-next').length, 3,
    'all fragment transitions retain their normal ordered settle')
})

test('final-frame selection cannot silently override an explicit frame selection', async () => {
  await assert.rejects(run({ captureHold: true, captureSlides: [1], captureFrames: [1], captureFinalFrame: true }),
    /final frame and explicit frames/)
})

test('Pictures explicitly omits diagnostics but retains settled final-frame PNG and source-box delivery', async () => {
  const delivered: boolean[] = []
  const { linear, calls } = await run({ captureFinalFrame: true, captureSlides: [1], includeDiagnostics: false,
    captureSlidePngs: { pixelWidth: 640, sourceBoxes: true }, onFrame: frame => { delivered.push(frame.ruleEvidenceComplete) },
  })
  const frame = linear.frames[0]
  assert.equal(frame.frame, 4)
  assert.equal(calls.filter(c => c.type === 'tlda-fragment-next').length, 3)
  const measure = calls.findIndex(c => c.type === 'tlda-measure-rendered-lines')
  assert.equal(calls[measure].includeDiagnostics, false)
  assert.equal(calls[measure + 1].type, 'tlda-raster-slide', 'readiness reply still precedes raster')
  assert.deepEqual(calls[measure + 1].expectedState, { slideId: 's0', indexh: 0, indexv: 0, current: 3, total: 3 })
  assert.equal(frame.pngBase64, 'cGljdHVyZQ==')
  assert.equal(frame.clip?.width, 640)
  assert.equal(frame.sourceBoxes?.[0].line, 12)
  assert.deepEqual(frame.blocks, [])
  assert.equal(frame.ruleEvidenceComplete, false)
  assert.equal(frame.overflowXPx, null)
  assert.deepEqual(delivered, [false])
})

test('PNG and final-frame defaults keep measuring; capture hold never omits either measurement', async () => {
  for (const options of [
    { captureSlidePngs: { pixelWidth: 640 }, captureFinalFrame: true },
    { captureHold: true, captureFinalFrame: true, includeDiagnostics: false },
  ]) {
    const { linear, calls } = await run({ ...options, captureSlides: [1] })
    const measures = calls.filter(c => c.type === 'tlda-measure-rendered-lines')
    assert.equal(measures.length, options.captureHold ? 2 : 1)
    assert.ok(measures.every(m => m.includeDiagnostics !== false))
    assert.equal(linear.frames[0].blocks[0].text, 's0f3')
    assert.equal(linear.frames[0].ruleEvidenceComplete, false, 'partial old bridge evidence remains incomplete')
    assert.equal(linear.frames[0].overflowXPx, null, 'missing overflow remains unknown')
  }
})

test('ordinary PNG, full-diagnostic final PNG and hold never request fragment restoration', async () => {
  for (const options of [
    {},
    { captureFinalFrame: true },
    { captureFinalFrame: true, includeDiagnostics: true },
    { includeDiagnostics: false },
    { captureHold: true, captureFinalFrame: true, includeDiagnostics: false },
  ]) {
    const { linear, calls } = await run({ ...options, captureSlides: [1], captureSlidePngs: { pixelWidth: 640 } },
      1, false, false, undefined, 1, null, undefined,
      data => data.type === 'tlda-slide-png' ? { ...data, copiedState: undefined } : data)
    const requests = calls.filter(call => call.type === 'tlda-raster-slide')
    assert.ok(requests.length > 0, 'positive control actually rasterizes')
    assert.ok(requests.every(call => call.expectedState === undefined))
    assert.ok(linear.frames.every(frame => frame.pngBase64 && !('copiedState' in frame)),
      'unchanged raster response is accepted only outside Pictures')
  }
})

test('a correlated resize readdress with the wrong group count cannot deliver a final picture', async () => {
  let delivered = false
  await assert.rejects(run({ captureSlides: [1], captureFinalFrame: true, includeDiagnostics: false, captureSlidePngs: { pixelWidth: 640 },
    onFrame: () => { delivered = true },
  }, 1, false, true, undefined, 1, null, undefined, data =>
    data.type === 'tlda-fragment-state' && data.current === 3 && String(data.requestId).includes('nav-6')
      ? { ...data, current: 0 } : data), /navigation expected visible groups 3, observed 0\/3/)
  assert.equal(delivered, false)
})

test('PNG delivery requires a complete matching snapshot witness, not a final walk label', async () => {
  for (const copiedState of [undefined, null, {}, { slideId: 's0', indexh: 0, indexv: 0, current: 0, total: 3 },
    { slideId: 'wrong', indexh: 0, indexv: 0, current: 3, total: 3 },
    { slideId: 's0', indexh: 0, indexv: 0, current: 3, total: '3' },
    { slideId: 's0', indexh: 0, indexv: 0, current: 3, total: 4 },
    { slideId: 's0', indexh: 0, indexv: 0, current: 3, total: 2 }]) {
    let delivered = false
    await assert.rejects(run({ captureSlides: [1], captureFinalFrame: true, includeDiagnostics: false, captureSlidePngs: { pixelWidth: 640 },
      onFrame: () => { delivered = true },
    }, 1, false, false, undefined, 1, null, undefined, data => data.type === 'tlda-slide-png' ? { ...data, copiedState } : data),
    /PNG snapshot expected.*observed/)
    assert.equal(delivered, false)
  }
})

test('Pictures rejects a higher copied total even when the requested visible count matches', async () => {
  let delivered = false
  await assert.rejects(run({ captureSlides: [1], captureFinalFrame: true, includeDiagnostics: false,
    captureSlidePngs: { pixelWidth: 640 }, onFrame: () => { delivered = true },
  }, 1, false, false, undefined, 1, null, undefined, data => data.type === 'tlda-slide-png'
    ? { ...data, copiedState: { slideId: 's0', indexh: 0, indexv: 0, current: 3, total: 4 } } : data),
  /PNG snapshot expected.*"total":3.*observed.*"total":4/)
  assert.equal(delivered, false)
})

test('omitted diagnostics keep cancellation at the existing measurement boundary', async () => {
  const controller = new AbortController()
  let delivered = false, rasterStarted = false
  await assert.rejects(run({ includeDiagnostics: false, captureSlides: [1], captureFinalFrame: true,
    captureSlidePngs: { pixelWidth: 640 }, signal: controller.signal,
    onStage: stage => {
      if (stage.stage === 'measure' && stage.state === 'running') controller.abort()
      if (stage.stage === 'raster-slide') rasterStarted = true
    },
    onFrame: () => { delivered = true },
  }), /measure at slide 1.*cancelled/)
  assert.equal(delivered, false)
  assert.equal(rasterStarted, false)
})

test('completed-frame delivery waits for hold remeasurement and finishes before the next slide starts', async () => {
  const delivered: Array<{ id: string; text: string }> = []
  let release!: () => void
  const pause = new Promise<void>(yes => { release = yes })
  let secondStarted = false
  const job = run({ captureHold: true, captureFinalFrame: true,
    onStage: stage => { if (stage.stage === 'slide-goto' && stage.slide === 2) secondStarted = true },
    onFrame: async frame => {
      delivered.push({ id: frame.slideId, text: frame.blocks[0].text })
      if (frame.slideId === 's0') await pause
    },
  }, -1, false, false, undefined, 1, null, count => `measurement-${count}`)
  try {
    const deadline = performance.now() + 2000
    while (!delivered.length && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(delivered, [{ id: 's0', text: 'measurement-2' }], 'callback observes the post-hold measurement')
    assert.equal(secondStarted, false, 'collector awaits delivery before navigating away')
    release()
    const result = await job
    assert.deepEqual(delivered, [{ id: 's0', text: 'measurement-2' }, { id: 's1', text: 'measurement-4' }])
    assert.deepEqual(result.linear.frames.map(frame => frame.blocks[0].text), delivered.map(frame => frame.text))
  } finally { release(); await job }
})

test('leaving view aborts a pending capture reply without retaining the message listener', async () => {
  const controller = new AbortController()
  await assert.rejects(run({ captureSlidePngs: { pixelWidth: 480 }, captureSlides: [1], signal: controller.signal,
    onStage: stage => { if (stage.stage === 'slide-goto' && stage.state === 'running') controller.abort() },
  }, 0), /cancelled/)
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

test('runViewerDeckCaptureRequest posts walkVersion and counts rendered pictures in sample.figureCount', async () => {
  const priorWindow = globalThis.window
  const priorDocument = globalThis.document
  const priorRaf = globalThis.requestAnimationFrame
  const priorFetch = globalThis.fetch
  globalThis.requestAnimationFrame = callback => { queueMicrotask(() => callback(0)); return 1 }
  const listeners = new Set<(e: unknown) => void>()
  let postedBody: Record<string, unknown> | null = null
  const emit = (data: unknown) => queueMicrotask(() => {
    for (const fn of [...listeners]) fn({ source: clone, data })
  })
  const clone = {
    postMessage(msg: { type: string; indexh?: number; indexv?: number; current?: number; requestId?: string }) {
      if (msg.type === 'tlda-read-panel-tabs') { emit({ type: 'tlda-panel-tabs', requestId: msg.requestId, defaults: [], extra: [] }); return }
      if (msg.type === 'tlda-measure-rendered-lines') {
        emit({
          type: 'tlda-rendered-lines',
          requestId: msg.requestId,
          measurement: {
            blocks: [{ tag: 'p', id: null, text: 'display math block', lines: [], reflowLines: [] }],
            pictures: [{
              tag: 'img',
              id: 'r-plot-svg',
              alt: null,
              kind: 'picture',
              figureIndex: null,
              pictureIndex: 1,
              elementIdentity: 1,
              layoutRect: { x: 20, y: 40, left: 20, right: 620, top: 40, bottom: 240, width: 600, height: 200 },
            }],
          },
        })
      } else if (msg.type === 'tlda-raster-slide') {
        emit({
          type: 'tlda-slide-png',
          requestId: msg.requestId,
          ok: true,
          pngBase64: 'iVBORw0KGgo=',
          copiedState: { slideId: 's1', indexh: 0, indexv: 0, current: 0, total: 0 },
          clip: { x: 0, y: 0, width: 645, height: 500 },
          ground: '#ffffff',
        })
      } else {
        emit({
          type: 'tlda-fragment-state',
          requestId: msg.requestId,
          indexh: msg.indexh ?? 0,
          indexv: msg.indexv ?? 0,
          current: msg.current ?? 0,
          total: 0,
          slideBox: { x: 0, y: 0, w: 1290, h: 1000 },
        })
      }
    },
  }
  const parent = {
    location: { href: 'https://example.test/', search: '' },
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: unknown) => void) => listeners.delete(fn),
  }
  const fakeFrame = { style: {} as { height?: string }, setAttribute() {}, contentWindow: clone, remove() {} }
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    postedBody = init?.body ? JSON.parse(init.body) : null
    return { ok: true, status: 200 } as Response
  }) as typeof fetch
  Object.assign(globalThis, {
    window: parent,
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      createElement: () => fakeFrame,
      body: { appendChild() {} },
    },
  })
  try {
    const job = runViewerDeckCaptureRequest({
      requestId: 'req-walk-test',
      project: 'conditioning-nov12',
      deckFile: 'decks/conditioning-nov12.html',
      slides: [1],
      frames: [1],
      slideMap: [{ slideIndex: 1, indexh: 0, indexv: 0, id: 's1' }],
      viewportW: 700,
      viewportH: 6200,
      dsf: 1,
    })
    emit({ type: 'tlda-deck-extent', slides: [{ index: 0, indexh: 0, indexv: 0, id: 's1', contentHeight: 1000 }] })
    await job
    assert.ok(postedBody)
    assert.equal(postedBody.walkVersion, WALK_VERSION)
    assert.equal((postedBody.walkSummary as { walkVersion?: number })?.walkVersion, WALK_VERSION)
    const states = postedBody.states as Array<{ walkVersion?: number; sample?: { figureCount?: number } }>
    assert.equal(states.length, 1)
    assert.equal(states[0].walkVersion, WALK_VERSION)
    assert.equal(states[0].sample?.figureCount, 1)
  } finally {
    Object.assign(globalThis, { window: priorWindow, document: priorDocument, requestAnimationFrame: priorRaf, fetch: priorFetch })
  }
})

test('wide display-math slide Box grows cloneW and re-addresses without clipping', async () => {
  const priorWindow = globalThis.window
  const priorDocument = globalThis.document
  const priorRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 0 }) as typeof requestAnimationFrame
  const listeners = new Set<(e: unknown) => void>()
  let gotoCalls = 0
  const emit = (data: Record<string, unknown>) => {
    for (const fn of [...listeners]) fn({ source: clone, data })
  }
  const clone = {
    postMessage(msg: Record<string, unknown>) {
      if (msg.type === 'tlda-read-panel-tabs') { emit({ type: 'tlda-panel-tabs', requestId: msg.requestId, defaults: [], extra: [] }); return }
      if (msg.type === 'tlda-measure-rendered-lines') {
        emit({
          type: 'tlda-rendered-lines',
          requestId: msg.requestId,
          measurement: {
            blocks: [{ tag: 'p', id: null, text: 'E[X | Y] = wide display math', lines: [] }],
            visibleTextRects: [],
            pictures: [],
            visibleTextFragments: [],
            figureFragmentText: [],
            boldText: [],
            overflowXPx: 330,
          },
        })
      } else if (msg.type === 'tlda-fragment-goto') {
        gotoCalls += 1
        // First fragment-goto reports 1620px wide math at x=0 inside 1290px clone;
        // after capture-resize widens cloneW to 2014px, re-address reports x=362.
        const x = gotoCalls === 1 ? 0 : 362
        emit({
          type: 'tlda-fragment-state',
          requestId: msg.requestId,
          indexh: msg.indexh ?? 0,
          indexv: msg.indexv ?? 0,
          current: msg.current ?? 0,
          total: 0,
          slideBox: {
            x,
            y: 0,
            w: 1620,
            h: 1000,
            authoredWidth: 1290,
            offsetWidth: 1290,
            scrollWidth: 1620,
            authoredHeight: 1000,
            offsetHeight: 1000,
            scrollHeight: 1000,
          },
        })
      } else {
        emit({
          type: 'tlda-fragment-state',
          requestId: msg.requestId,
          indexh: msg.indexh ?? 0,
          indexv: msg.indexv ?? 0,
          current: 0,
          total: 0,
          slideBox: { x: 0, y: 0, w: 1620, h: 1000 },
        })
      }
    },
  }
  const parent = {
    location: { href: 'https://example.test/', search: '' },
    addEventListener: (_: string, fn: (e: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: unknown) => void) => listeners.delete(fn),
    __tldaLinearizeFrames: [] as Array<{ key: number; cloneW: number; slideBox: { x: number; w: number; authoredWidth?: number; scrollWidth?: number } | null }>,
    __tldaLinearizeRelease: 1,
  }
  const fakeFrame = { style: {} as { width?: string; height?: string }, setAttribute() {}, contentWindow: clone, remove() {} }
  Object.assign(globalThis, {
    window: parent,
    document: { createElement: () => fakeFrame, body: { appendChild() {} } },
  })
  try {
    const stages: string[] = []
    const run = collectDeckLinear('/docs/p/deck.html', {
      captureHold: true,
      captureSlides: [1],
      onStage: s => { if (s.state === 'done') stages.push(s.stage) },
    })
    emit({ type: 'tlda-deck-extent', slides: [{ index: 0, indexh: 0, indexv: 0, id: 'the-picture', contentHeight: 1000, contentWidth: 1620 }] })
    const result = await run
    assert.ok(stages.includes('capture-resize'), 'expected capture-resize when slideBox.w > cloneW')
    assert.ok(stages.includes('capture-readdress'), 'expected capture-readdress after widening cloneW')
    assert.equal(fakeFrame.style.width, '2014px')
    assert.equal(parent.__tldaLinearizeFrames.length, 1)
    assert.equal(parent.__tldaLinearizeFrames[0].cloneW, 2014)
    assert.equal(parent.__tldaLinearizeFrames[0].slideBox?.w, 1620)
    assert.equal(parent.__tldaLinearizeFrames[0].slideBox?.authoredWidth, 1290)
    assert.equal(parent.__tldaLinearizeFrames[0].slideBox?.scrollWidth, 1620)
    assert.ok((parent.__tldaLinearizeFrames[0].slideBox!.x + parent.__tldaLinearizeFrames[0].slideBox!.w) <= parent.__tldaLinearizeFrames[0].cloneW)
    assert.equal(result.frames[0].slideBox?.w, 1620)
  } finally {
    Object.assign(globalThis, { window: priorWindow, document: priorDocument, requestAnimationFrame: priorRaf })
  }
})

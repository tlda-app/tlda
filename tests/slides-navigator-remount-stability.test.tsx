/**
 * A SlidesNavigator re-render with an equal-content `document` prop must not
 * reset the deck.
 *
 * The navigator's mount effect depends on the `document` prop identity, and
 * the parent's presentationDocument memo used to recompute on every render
 * (presentationRoute returned a fresh object per call). So any ambient parent
 * re-render re-ran "initial navigation" and snapped a fix-era deck back to
 * 1/31 — the story-2 nondeterministic counter resets (Sep 24 verdict: resets
 * on confirmed clicks AND with no click at all, oscillation 1–8, same code
 * behaving differently across loads). This test re-renders with a
 * new-identity equal-content document — exactly what the churned memo handed
 * down — and requires position and camera to survive it.
 *
 * Opaque origin on purpose: sessionStorage throws, so the per-tab resume mask
 * cannot hide the reset. The invariant must hold without storage.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

function deckDocument() {
  return {
    name: 'qtm285-book',
    format: 'slides',
    pages: [{ shapeId: 'shape:deck', bounds: { x: 0, y: 0 } }],
    deckLayout: {
      rects: [
        { x: 0, y: 0, width: 960, height: 640, indexh: 0, indexv: 0 },
        { x: 1000, y: 0, width: 960, height: 640, indexh: 1, indexv: 0 },
        { x: 2000, y: 0, width: 960, height: 640, indexh: 2, indexv: 0 },
      ],
    },
  }
}

function resetTestDeck() {
  const doc = deckDocument()
  doc.name = 'slides-fragment-reset-test'
  doc.pages[0].shapeId = 'shape:fragment-reset-test'
  doc.deckLayout.rects[1] = { ...doc.deckLayout.rects[1], x: 0, y: 700, indexh: 0, indexv: 1 }
  doc.deckLayout.rects[2] = { ...doc.deckLayout.rects[2], x: 1000, indexh: 1 }
  return doc
}

test('existing controls target writing fragments and keep slide navigation in the vertical column', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://tlda.test/' })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true } })
  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlidesNavigator } = await import('../src/SlidesNavigator.tsx')
  const primary = { id: 'shape:writing-controls', type: 'html-page', x: 0, y: 0,
    props: { url: '/deck.html?_tldaDeck=1', w: 3000, h: 640 }, meta: {} }
  const writing = { ...primary, id: `${primary.id}-writing`, x: -3000,
    props: { ...primary.props, h: 3200, w: 960 },
    meta: { managedKind: 'deck-writing', canonicalDeckShapeId: primary.id } }
  const doc = { ...deckDocument(), name: 'writing-controls',
    pages: [{ shapeId: primary.id, bounds: { x: 0, y: 0 } }],
    slideInfo: [{ width: 960, height: 640, slides: [0, 1, 2].map(index => ({ index, indexh: index, indexv: 0, id: `slide-${index}` })) }] }
  const messages: Array<{ target: string; type: string; indexh?: number }> = []
  const frames = new Map<string, HTMLIFrameElement>()
  for (const record of [primary, writing]) {
    const holder = document.createElement('div'), frame = document.createElement('iframe')
    holder.dataset.shapeId = record.id; holder.append(frame); document.body.append(holder)
    frames.set(record.id, frame)
    Object.defineProperty(frame.contentWindow!, 'postMessage', { configurable: true,
      value: (message: { type: string; indexh?: number }) => messages.push({ target: record.id, ...message }) })
  }
  let camera = { x: 3000, y: 0, z: 1 }
  const cameraCalls: typeof camera[] = []
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [primary, writing], getIsReadonly: () => false,
    getShape: (id: string) => id === primary.id ? primary : id === writing.id ? writing : undefined,
    getShapePageBounds: (id: string) => { const s = id === primary.id ? primary : writing; return { x: s.x, y: s.y, w: s.props.w, h: s.props.h } },
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200 / camera.z, minY: -camera.y, maxY: -camera.y + 800 / camera.z }),
    getCamera: () => camera,
    setCamera: (target: typeof camera) => { camera = target; cameraCalls.push(target); for (const listen of listeners) listen() },
    store: { get: () => null, listen: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const button = (label: string) => document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null
  const click = async (label: string) => { const control = button(label); assert.ok(control, `${label} stays visible`); await act(async () => control.click()) }
  const report = async (current: number, indexh = 0) => act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', { data: {
      type: 'tlda-fragment-state', shapeId: writing.id, indexh, indexv: 0, current, total: 2,
    } }))
  })
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  const writingExtent = async (source = frames.get(writing.id)!.contentWindow) => act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', {
      source,
      data: { type: 'tlda-deck-extent', shapeId: writing.id, width: 960, height: 640,
        slides: doc.slideInfo[0].slides },
    }))
  })
  messages.length = 0
  await writingExtent(frames.get(primary.id)!.contentWindow)
  assert.deepEqual(messages, [], 'another frame cannot announce Writing readiness')
  await writingExtent()
  assert.deepEqual(messages, [
    { target: writing.id, type: 'tlda-slide-goto', indexh: 0, indexv: 0 },
    { target: writing.id, type: 'tlda-fragment-goto', indexh: 0, indexv: 0, current: 0 },
  ], 'ordinary initial Writing readiness addresses the visible slide without a transition click')
  assert.equal(cameraCalls.length, 0, 'initial Writing readiness preserves the existing camera')
  assert.ok(button('Advance'), 'writing view retains Advance')
  assert.ok(button('Previous slide'), 'writing view retains the previous-slide jump')
  assert.ok(document.querySelector('.slides-nav-counter'), 'writing view retains the counter')
  await report(0)
  assert.ok(button('Next slide'), 'the existing skip control remains available')
  messages.length = 0
  await click('Advance')
  assert.deepEqual(messages, [{ target: writing.id, type: 'tlda-fragment-next', indexh: 0, indexv: 0 }])
  assert.equal(cameraCalls.length, 0, 'stepping a fragment does not move the camera')
  await report(1)
  messages.length = 0
  await click('Previous fragment')
  assert.deepEqual(messages, [{ target: writing.id, type: 'tlda-fragment-prev', indexh: 0, indexv: 0 }])
  for (const [key, type] of [
    ['ArrowRight', 'tlda-fragment-next'], ['PageDown', 'tlda-fragment-next'], ['PageUp', 'tlda-fragment-prev'],
  ]) {
    messages.length = 0
    await act(async () => frames.get(writing.id)!.contentDocument!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })))
    assert.deepEqual(messages, [{ target: writing.id, type, indexh: 0, indexv: 0 }])
  }
  const input = document.createElement('textarea'); document.body.append(input)
  messages.length = 0
  for (const key of [' ', 'ArrowRight', 'PageDown', 'PageUp']) {
    await act(async () => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })))
  }
  assert.equal(messages.length, 0, 'typing in a writer input does not advance the deck')
  await click('Next slide')
  assert.deepEqual(camera, { x: 3000, y: -1280, z: 1 }, 'slide navigation preserves the writing column and zoom')
  assert.match(document.querySelector('.slides-nav-counter')!.textContent!, /2 \/ 3/)
  await report(1, 1)
  messages.length = 0
  cameraCalls.length = 0
  await writingExtent()
  assert.deepEqual(messages, [
    { target: writing.id, type: 'tlda-slide-goto', indexh: 1, indexv: 0 },
    { target: writing.id, type: 'tlda-fragment-goto', indexh: 1, indexv: 0, current: 1 },
  ], 'Writing readiness reasserts the non-first selected slide and its current fragment')
  assert.equal(cameraCalls.length, 0, 'repeated readiness never refits Writing')
  assert.match(document.querySelector('.slides-nav-counter')!.textContent!, /2 \/ 3.*\(1\/2\)/)
  const previewExtent = async (height: number) => act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: frames.get(primary.id)!.contentWindow,
      data: { type: 'tlda-deck-extent', shapeId: primary.id, width: 960, height: 640,
        slides: doc.slideInfo[0].slides.map(slide => ({ ...slide, contentHeight: height })) },
    }))
  })
  cameraCalls.length = 0
  await previewExtent(800)
  assert.equal(cameraCalls.length, 0, 'late preview extent cannot refit an active writing navigation target')
  assert.deepEqual(camera, { x: 3000, y: -1280, z: 1 })
  assert.ok(button('Return to deck preview'), 'Writing survives a late preview extent')
  await click('Previous slide')
  assert.deepEqual(camera, { x: 3000, y: 0, z: 1 })
  await click('Return to deck preview')
  assert.ok(camera.x < 500, 'only Preview returns to the preview arrangement')
  assert.equal(messages.at(-1)?.target, primary.id)
  messages.length = 0
  await writingExtent()
  assert.deepEqual(messages, [], 'an offscreen Writing extent does not change Preview or reset its fragments')
  cameraCalls.length = 0
  await previewExtent(900)
  assert.ok(cameraCalls.length > 0, 'preview still refits a changed measured extent when preview is viewed')
})

test('equal-content document prop keeps deck position and camera', async (t) => {
  const { JSDOM } = await import('jsdom')
  // No url: opaque origin, sessionStorage throws — the resume mask is off.
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true })
  t.after(() => dom.window.close())
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlidesNavigator } = await import('../src/SlidesNavigator.tsx')

  const cameraCalls: Array<{ target: unknown; opts: unknown }> = []
  let camera = { x: 0, y: 0, z: 1 }
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [],
    getIsReadonly: () => false,
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200 / camera.z, minY: -camera.y, maxY: -camera.y + 800 / camera.z }),
    getCamera: () => camera,
    setCamera: (target: typeof camera, opts: unknown) => {
      camera = target
      cameraCalls.push({ target, opts })
      for (const listen of listeners) listen()
    },
    store: { get: (_id: string) => null, listen: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const counterText = () =>
    (document.querySelector('.slides-nav-counter')?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const clickFirstNext = async () => {
    const next = document.querySelector('.slides-nav-button--next') as HTMLElement | null
    assert.ok(next, 'an Advance control must exist')
    await act(async () => { next.click() })
  }

  const root = createRoot(document.getElementById('root')!)
  await act(async () => {
    root.render(createElement(SlidesNavigator as any, { editor, document: deckDocument() }))
  })
  assert.equal(counterText(), '1 / 3')

  await clickFirstNext()
  assert.equal(counterText(), '2 / 3')

  // The churned parent memo handed down a fresh object per render: same deck,
  // new identity. Position and camera must survive that.
  cameraCalls.length = 0
  await act(async () => {
    root.render(createElement(SlidesNavigator as any, { editor, document: deckDocument() }))
  })
  assert.equal(counterText(), '2 / 3', 'an identity-only document prop must not reset the counter')
  assert.equal(cameraCalls.length, 0, 'an identity-only document prop must not re-snap the camera')

  // And the navigator still works afterwards.
  await clickFirstNext()
  assert.equal(counterText(), '3 / 3')

  // A source scroll or manual pan selects the slide without asking the
  // navigator to fit it. Its controls must follow without changing the camera.
  cameraCalls.length = 0
  await act(async () => {
    camera = { x: 100, y: 80, z: 1 }
    for (const listen of listeners) listen()
    await new Promise(resolve => setTimeout(resolve, 150))
  })
  assert.equal(counterText(), '1 / 3', 'counter follows the actual camera')
  assert.equal(cameraCalls.length, 0, 'following a pan does not refit it')
  await clickFirstNext()
  assert.equal(counterText(), '2 / 3', 'Next advances from the slide the reader is on')

  await act(async () => root.unmount())
})

for (const forwardInput of ['Advance', 'ArrowRight', 'PageDown', 'pen wheel']) {
test(`${forwardInput} steps fragments then slides in reading order, preserving explicit jumps`, async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: 'https://tlda.test/',
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlidesNavigator } = await import('../src/SlidesNavigator.tsx')
  const { DECK_STEP_EVENT } = await import('../src/deckNavHandshake.ts')
  const doc = resetTestDeck()
  doc.name += forwardInput
  doc.pages[0].shapeId += forwardInput
  const messages: Array<{ type: string; indexh?: number; indexv?: number }> = []
  const iframe = document.createElement('iframe')
  const shape = document.createElement('div')
  shape.dataset.shapeId = doc.pages[0].shapeId
  shape.append(iframe)
  document.body.append(shape)
  Object.defineProperty(iframe.contentWindow!, 'postMessage', {
    configurable: true,
    value: (message: { type: string; indexh?: number; indexv?: number }) => messages.push(message),
  })

  let camera = { x: 0, y: 0, z: 1 }
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [],
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200 / camera.z, minY: -camera.y, maxY: -camera.y + 800 / camera.z }),
    getIsReadonly: () => false,
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getCamera: () => camera,
    setCamera: (target: typeof camera) => { camera = target; for (const listen of listeners) listen() },
    store: { get: (_id: string) => null, listen: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
  })
  const counterText = () =>
    (document.querySelector('.slides-nav-counter')?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const button = (label: string) =>
    document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null
  const advanceButton = () =>
    document.querySelector('.slides-nav-button--next') as HTMLButtonElement | null
  const jumpButton = () =>
    document.querySelector('.slides-nav-button--next-slide') as HTMLButtonElement | null
  const click = async (label: string) => {
    const target = button(label)
    assert.ok(target, `${label} control must exist`)
    await act(async () => { target.click() })
  }
  const forward = async () => {
    if (forwardInput === 'Advance') return click('Advance')
    // The pen wheel's step at the circle, and its ghost clicker, advance exactly as Advance does.
    if (forwardInput === 'pen wheel') return act(async () => {
      window.dispatchEvent(new dom.window.CustomEvent(DECK_STEP_EVENT, { detail: { shapeId: doc.pages[0].shapeId, step: 'next' } }))
    })
    await act(async () => {
      iframe.contentDocument!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: forwardInput, bubbles: true, cancelable: true,
      }))
    })
  }
  const report = async (index: number, current: number, total = 2) => {
    const { indexh, indexv } = doc.deckLayout.rects[index]
    await act(async () => {
      window.dispatchEvent(new dom.window.MessageEvent('message', {
        data: { type: 'tlda-fragment-state', shapeId: doc.pages[0].shapeId, indexh, indexv, current, total },
      }))
    })
  }

  await act(async () => {
    root.render(createElement(SlidesNavigator as any, { editor, document: doc }))
  })
  assert.equal(counterText(), '1 / 3')
  assert.equal(button('Previous slide')?.disabled, true)
  assert.equal(advanceButton()?.disabled, false)
  assert.equal(advanceButton()?.querySelector('polyline')?.getAttribute('points'), '9 6 15 12 9 18')
  assert.equal(jumpButton(), null)
  assert.equal(button('Previous fragment'), null)
  assert.equal(button('Previous slide')?.querySelector('g')?.getAttribute('transform'), 'rotate(180 12 12)')

  await report(0, 0)
  assert.equal(button('Previous fragment'), null)
  assert.equal(advanceButton()?.disabled, false)
  assert.equal(jumpButton()?.disabled, false)
  assert.equal(jumpButton()?.querySelector('polyline')?.getAttribute('points'), '7 6 13 12 7 18')
  assert.equal(jumpButton()?.querySelector('line')?.getAttribute('x1'), '17')

  messages.length = 0
  await forward()
  assert.deepEqual(messages, [{ type: 'tlda-fragment-next', indexh: 0, indexv: 0 }])
  assert.match(counterText(), /^1 \/ 3/)
  await report(0, 1)
  const back = button('Previous fragment')!
  assert.ok(back)
  assert.equal(back.querySelector('polyline')?.getAttribute('points'), '15 18 9 12 15 6')
  assert.equal(back.querySelector('svg')?.getAttribute('width'), '20')
  assert.equal(back.style.width, '48px', 'the small glyph keeps the existing finger-sized target')
  assert.ok(back.compareDocumentPosition(advanceButton()!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.ok(advanceButton()!.compareDocumentPosition(jumpButton()!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.equal(button('Previous slide')?.disabled, true, 'slide boundary is independent of fragment position')
  let leakedPointerEvents = 0
  const onPointer = () => { leakedPointerEvents++ }
  document.addEventListener('pointerdown', onPointer)
  await act(async () => back.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })))
  document.removeEventListener('pointerdown', onPointer)
  assert.equal(leakedPointerEvents, 0, 'navigation taps retain the guard against canvas pen marks')
  messages.length = 0
  await click('Previous fragment')
  assert.deepEqual(messages, [{ type: 'tlda-fragment-prev', indexh: 0, indexv: 0 }])
  assert.match(counterText(), /^1 \/ 3/)

  await report(0, 2)
  assert.equal(advanceButton()?.disabled, false, 'Advance continues to the next slide after the final fragment')
  assert.equal(jumpButton()?.disabled, false, 'jump remains available after the final fragment')
  messages.length = 0
  await forward()
  assert.equal(counterText(), '2 / 3')
  assert.ok(messages.some(message => message.type === 'tlda-slide-goto' && message.indexh === 0 && message.indexv === 1),
    'logical forward enters the next vertical slide before the next horizontal stack')
  const resets = messages.filter(message => message.type === 'tlda-fragment-prev')
  assert.equal(resets.length, 2)
  assert.ok(resets.every(message => message.indexh === 0 && message.indexv === 0))

  await report(1, 0, 0)
  messages.length = 0
  await forward()
  assert.equal(counterText(), '3 / 3', 'a slide without fragments advances directly')
  assert.ok(messages.some(message => message.type === 'tlda-slide-goto' && message.indexh === 1 && message.indexv === 0))
  await click('Previous slide')
  await report(1, 1)
  messages.length = 0
  await click('Previous slide')
  assert.match(counterText(), /^1 \/ 3.*\(0\/2\)$/)
  assert.equal(messages.filter(message => message.type === 'tlda-fragment-prev' && message.indexh === 0 && message.indexv === 1).length, 1,
    'left edge jumps the whole slide and resets its outgoing fragment state')
  assert.equal(button('Previous fragment'), null)

  await click('Next slide')
  assert.match(counterText(), /^2 \/ 3.*\(0\/2\)$/)
  await click('Next slide')
  assert.equal(counterText(), '3 / 3')
  assert.equal(advanceButton()?.disabled, true)
  assert.equal(jumpButton(), null, 'no-fragment slide has only the ordinary right arrow')

  await report(2, 0)
  assert.equal(jumpButton()?.disabled, true, 'last slide cannot jump beyond the deck')
  assert.equal(advanceButton()?.disabled, false, 'last slide can still step its fragments')
  assert.equal(button('Previous fragment'), null)
  messages.length = 0
  await forward()
  assert.deepEqual(messages, [{ type: 'tlda-fragment-next', indexh: 1, indexv: 0 }],
    'forward steps a fragment group even on the final slide')
  await report(2, 2)
  assert.equal(advanceButton()?.disabled, true)
  assert.ok(button('Previous fragment'))
  assert.equal(button('Previous slide')?.disabled, false)
  messages.length = 0
  await forward()
  assert.deepEqual(messages, [], 'logical forward stops at the end of the deck')
  await click('Next slide')
  assert.match(counterText(), /^3 \/ 3/)
  await click('Previous slide')
  assert.match(counterText(), /^2 \/ 3.*\(0\/2\)$/)
  await click('Next slide')
  assert.match(counterText(), /^3 \/ 3.*\(0\/2\)$/)
  await report(2, 1)
  messages.length = 0
  await act(async () => {
    camera = { x: 0, y: 0, z: 1 }
    for (const listen of listeners) listen()
    await new Promise(resolve => setTimeout(resolve, 150))
  })
  assert.match(counterText(), /^1 \/ 3.*\(0\/2\)$/)
  assert.equal(messages.filter(message => message.type === 'tlda-fragment-prev' && message.indexh === 1 && message.indexv === 0).length, 1,
    'leaving by canvas pan also resets the slide being left')
})
}

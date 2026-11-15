/**
 * Verification of the scrollable outline wheel under the deck clicker and
 * shared deckProtocol across DeckNavControls, SlidesNavigator (testing), and
 * ClassroomDeckNavigator (Classroom).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import type { Editor, TLShapeId } from 'tldraw'
import type { SvgDocument } from '../src/svgDocumentLoader.ts'

const rawSetInterval = globalThis.setInterval
const rawSetTimeout = globalThis.setTimeout
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const handle = rawSetInterval(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setInterval
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const handle = rawSetTimeout(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setTimeout

registerHooks({
  load(url, context, next) {
    if (url.includes('/node_modules/tldraw/') || url.endsWith('/node_modules/tldraw')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          'export const stopEventPropagation = (e) => e?.stopPropagation?.()',
          'export const useValue = (_name, fn) => fn()',
          'export const useEditor = () => null',
          'export const createShapeId = (id) => `shape:${id}`',
          'export const AssetRecordType = { createId: (id) => `asset:${id}` }',
          'export const DefaultColorStyle = {}',
          'export class Box { constructor(x=0,y=0,w=0,h=0){this.x=x;this.y=y;this.w=w;this.h=h;this.width=w;this.height=h} }',
          'export class BaseBoxShapeUtil {}',
          'export class HTMLContainer {}',
          'export const T = { string: {}, number: {}, boolean: {}, any: {}, optional: () => ({}), arrayOf: () => ({}), object: () => ({}) }',
        ].join('\n'),
      }
    }
    if (url.endsWith('/src/DeckWorkflow.tsx')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const DeckWorkflowControls=({arrangementControl})=>arrangementControl ?? null',
      }
    }
    if (url.endsWith('/src/DeckRConsole.tsx')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const DeckRConsole=()=>null',
      }
    }
    if (url.endsWith('/src/fleet-data-adapter.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          'export const useFleetIdentity = () => ({ id: "fleet:skip", name: "skip" })',
          'export const sendMessage = async () => {}',
        ].join('\n'),
      }
    }
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
    return next(url, context)
  },
})

test('Scrollable outline wheel under the clicker and shared deckProtocol in DeckNavControls, SlidesNavigator, and ClassroomDeckNavigator', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: 'https://tlda.test/',
  })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: 'https://example.test', ws: 'wss://example.test' },
      store: { http: 'https://example.test', ws: 'wss://example.test' },
      licenseKey: '',
      pages: 'store',
      basePath: '/',
    },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    MessageEvent: dom.window.MessageEvent,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  dom.window.setInterval = globalThis.setInterval
  dom.window.setTimeout = globalThis.setTimeout

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { DeckNavControls, GhostDeckClicker } = await import('../src/DeckNavControls.tsx')
  const { SlidesNavigator } = await import('../src/SlidesNavigator.tsx')
  const { ClassroomDeckNavigator } = await import('../src/classroom/ClassroomDeck.tsx')
  const { dispatchFilterEvents, setChatSubscriptionTransport } = await import('../src/fleet/chat-subscription.mjs')

  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ''
    dom.window.close()
  })

  // --- Part A: DeckNavControls outline wheel structure, section bars, thumb, and event swallowing ---
  const slides = [
    { index: 0, title: 'Title Slide', isSection: false, fragments: [] },
    { index: 1, title: '1. Identification', isSection: true, fragments: [] },
    {
      index: 2,
      title: 'Estimator Variance',
      isSection: false,
      fragments: [
        { step: 1, title: 'Simulation' },
        { step: 2, title: null },
      ],
    },
    { index: 3, title: 'Conclusion', isSection: false, fragments: [] },
  ]

  const calls: Array<{ kind: string; slide?: number; step?: number }> = []

  await act(async () => {
    root.render(
      createElement(DeckNavControls, {
        currentSlide: 2,
        totalSlides: 4,
        fragment: { current: 0, total: 2 },
        slides,
        onPrevSlide: () => calls.push({ kind: 'prev-slide' }),
        onNextSlide: () => calls.push({ kind: 'next-slide' }),
        onAdvance: () => calls.push({ kind: 'advance' }),
        onPrevFragment: () => calls.push({ kind: 'prev-fragment' }),
        onSelectSlide: slide => calls.push({ kind: 'select-slide', slide }),
        onSelectFragment: (slide, step) => calls.push({ kind: 'select-fragment', slide, step }),
      }),
    )
  })

  assert.equal(document.querySelector('.slides-fragment-counter'), null, 'old slides-fragment-counter is removed')
  const wheel = document.querySelector('.slides-outline-wheel') as HTMLElement | null
  assert.ok(wheel, 'renders .slides-outline-wheel under .slides-nav-cluster')
  assert.ok(wheel.closest('.slides-nav-cluster'), 'wheel sits inside .slides-nav-cluster')

  const sectionBars = wheel.querySelectorAll('.slides-outline-section-bar')
  assert.equal(sectionBars.length, 1, 'exactly one horizontal section bar for slide 1')
  assert.equal(sectionBars[0].getAttribute('data-section-slide'), '1')

  const slideRows = wheel.querySelectorAll<HTMLButtonElement>('[data-outline-kind="slide"]')
  assert.equal(slideRows.length, 4)
  for (const row of slideRows) {
    assert.equal(row.getAttribute('data-depth'), '0', 'all slide rows sit at flat depth 0')
  }
  assert.deepEqual(
    Array.from(slideRows, row => row.querySelector('.slides-outline-label')?.textContent),
    ['Title Slide', '1. Identification', 'Estimator Variance', 'Conclusion'],
  )

  const fragRows = wheel.querySelectorAll<HTMLButtonElement>('[data-outline-kind="fragment"], .slides-outline-row--fragment')
  assert.equal(fragRows.length, 0, 'outline wheel renders slide titles only, with no child fragment rows')

  const activeAtZero = wheel.querySelectorAll('[data-active="true"]')
  assert.equal(activeAtZero.length, 1)
  assert.equal(activeAtZero[0], slideRows[2])
  assert.equal(slideRows[2].querySelector('.slides-outline-thumb')?.textContent, '›')
  assert.equal((slideRows[2].querySelector('.slides-outline-thumb') as HTMLElement).style.transform, '')
  assert.equal(slideRows[2].getAttribute('data-fragment-current'), '0')
  assert.equal(slideRows[2].getAttribute('data-fragment-total'), '2')
  assert.equal(slideRows[2].querySelector('.slides-outline-fragment-progress'), null, 'no fragment counter before stepping into fragments')

  const slideLintIndicators = new Map([
    [1, { severity: 'forbidden' as const, color: '#d97706', tooltip: 'title-wrap: title wraps' }],
    [2, { severity: 'discouraged' as const, color: '#64748b', tooltip: 'low-pcfg-logprob: ranks #1' }],
  ])

  await act(async () => {
    root.render(
      createElement(DeckNavControls, {
        currentSlide: 2,
        totalSlides: 4,
        fragment: { current: 1, total: 2 },
        slides,
        slideLintIndicators,
        onPrevSlide: () => {},
        onNextSlide: () => {},
        onAdvance: () => {},
        onPrevFragment: () => {},
        onSelectSlide: slide => calls.push({ kind: 'select-slide', slide }),
        onSelectFragment: (slide, step) => calls.push({ kind: 'select-fragment', slide, step }),
      }),
    )
  })
  assert.equal(wheel.querySelectorAll('.slides-outline-row--fragment').length, 0, 'still no child fragment rows partway through fragments')
  assert.equal(slideRows[2].getAttribute('data-active'), 'true', 'current slide row remains active when partway through fragments')
  assert.equal(slideRows[2].getAttribute('data-fragment-current'), '1')
  assert.equal(slideRows[2].getAttribute('data-fragment-total'), '2')
  assert.equal(slideRows[2].querySelector('.slides-outline-thumb')?.textContent, '›')
  assert.equal((slideRows[2].querySelector('.slides-outline-thumb') as HTMLElement).style.transform, 'translateY(2px)')
  assert.equal(slideRows[2].querySelector('.slides-outline-fragment-progress')?.textContent, '1/2')

  await act(async () => {
    root.render(
      createElement(DeckNavControls, {
        currentSlide: 2,
        totalSlides: 4,
        fragment: { current: 2, total: 2 },
        slides,
        slideLintIndicators,
        onPrevSlide: () => {},
        onNextSlide: () => {},
        onAdvance: () => {},
        onPrevFragment: () => {},
        onSelectSlide: slide => calls.push({ kind: 'select-slide', slide }),
        onSelectFragment: (slide, step) => calls.push({ kind: 'select-fragment', slide, step }),
      }),
    )
  })
  assert.equal(slideRows[2].getAttribute('data-active'), 'true')
  assert.equal((slideRows[2].querySelector('.slides-outline-thumb') as HTMLElement).style.transform, 'translateY(4px)')
  assert.equal(slideRows[2].querySelector('.slides-outline-fragment-progress')?.textContent, '2/2')

  const dot0 = wheel.querySelector('[data-outline-lint-dot="0"]')
  const dot1 = wheel.querySelector<HTMLElement>('[data-outline-lint-dot="1"]')
  const dot2 = wheel.querySelector<HTMLElement>('[data-outline-lint-dot="2"]')
  const dot3 = wheel.querySelector('[data-outline-lint-dot="3"]')
  assert.equal(dot0, null, 'unflagged slide 0 has no lint dot')
  assert.equal(dot3, null, 'unflagged slide 3 has no lint dot')
  assert.ok(dot1, 'flagged slide 1 renders 6px lint dot')
  assert.equal(dot1.getAttribute('data-severity'), 'forbidden')
  assert.equal(dot1.getAttribute('title'), 'title-wrap: title wraps')
  assert.ok(dot2, 'flagged slide 2 renders 6px lint dot')
  assert.equal(dot2.getAttribute('data-severity'), 'discouraged')
  assert.equal(dot2.getAttribute('title'), 'low-pcfg-logprob: ranks #1')

  await act(async () => {
    dot1.click()
    slideRows[3].click()
  })
  assert.deepEqual(calls, [
    { kind: 'select-slide', slide: 1 },
    { kind: 'select-slide', slide: 3 },
  ])

  let parentWheelFired = false
  let parentPointerDownFired = false
  document.body.addEventListener('wheel', () => {
    parentWheelFired = true
  })
  document.body.addEventListener('pointerdown', () => {
    parentPointerDownFired = true
  })
  wheel.dispatchEvent(new dom.window.Event('wheel', { bubbles: true }))
  slideRows[2].dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }))
  assert.equal(parentWheelFired, false, 'wheel event propagation stopped at outline wheel')
  assert.equal(parentPointerDownFired, false, 'pointerdown propagation stopped at outline row')

  await act(async () => {
    root.render(
      createElement(GhostDeckClicker, {
        x: 200,
        y: 120,
        anchor: 'advance',
        currentSlide: 0,
        totalSlides: 4,
        fragment: { current: 1, total: 2 },
        onPrevSlide: () => {},
        onNextSlide: () => {},
        onAdvance: () => {},
        onPrevFragment: () => {},
      }),
    )
  })
  const ghostPrevSlide = document.querySelector<HTMLButtonElement>('.slides-nav-ghost [data-ghost-anchor="prev-slide"]')!
  const ghostAdvance = document.querySelector<HTMLButtonElement>('.slides-nav-ghost [data-ghost-anchor="advance"]')!
  assert.equal(ghostPrevSlide.disabled, true)
  assert.equal(ghostPrevSlide.style.opacity, '0.1', 'disabled ghost button keeps 0.1 opacity')
  assert.equal(ghostAdvance.disabled, false)
  assert.equal(ghostAdvance.style.opacity, '0.45', 'enabled ghost button uses 0.45 rest opacity')

  // --- Part B: SlidesNavigator & ClassroomDeckNavigator integration ---
  const primaryId = 'shape:deck-main' as TLShapeId
  const primary = {
    id: primaryId,
    type: 'html-page',
    x: 0,
    y: 0,
    opacity: 1,
    props: { url: '/deck.html?_tldaDeck=1', w: 3000, h: 700 },
    meta: {},
  }
  const holder = document.createElement('div')
  const frame = document.createElement('iframe')
  holder.dataset.shapeId = primaryId
  holder.append(frame)
  document.body.append(holder)

  const messages: Array<Record<string, unknown>> = []
  Object.defineProperty(frame.contentWindow!, 'postMessage', {
    configurable: true,
    value: (msg: Record<string, unknown>) => messages.push(msg),
  })

  let camera = { x: 0, y: 0, z: 1 }
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [primary],
    getIsReadonly: () => false,
    getShape: (id: string) => (id === primaryId ? primary : undefined),
    getShapePageBounds: () => ({ x: 0, y: 0, w: 3000, h: 700 }),
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200, minY: -camera.y, maxY: -camera.y + 800 }),
    getCamera: () => camera,
    setCamera: (next: typeof camera) => {
      camera = next
    },
    store: {
      get: (id: string) => (id === 'shape:doc-version--sentinel' ? { props: { commitHash: 'abc1234' } } : primary),
      put: () => {},
      update: () => {},
      listen: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
  } as unknown as Editor

  setChatSubscriptionTransport((op: string, payload: { subId?: string; filter?: string[][][] }) => {
    if (op === 'subscribe-filter' && payload?.subId && payload.filter?.[0]?.[0]?.[1] === 'grammar') {
      dispatchFilterEvents({
        subId: payload.subId,
        events: [
          {
            id: 77,
            type: 'chat',
            timestamp: new Date(1000).toISOString(),
            from_id: 'fleet:grammar',
            recipients: ['fleet:deck-worker'],
            metadata: {
              type: 'lint_card',
              linter: 'slides',
              project: 'outline-wheel-deck',
              hash: 'abc1234',
              flags: [
                {
                  slideKey: 'monte-carlo',
                  slideNumber: 3,
                  title: 'Monte Carlo',
                  rule: 'title-wrap',
                  severity: 'forbidden',
                  summary: 'title wraps onto two lines',
                },
              ],
            },
          },
        ],
      })
    }
    return Promise.resolve()
  })

  const doc = {
    name: 'outline-wheel-deck',
    format: 'slides',
    pages: [{ shapeId: primaryId, bounds: { x: 0, y: 0 }, width: 960, height: 700 }],
    deckLayout: {
      rects: [
        { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 960, height: 700 },
        { index: 1, indexh: 1, indexv: 0, x: 1440, y: 0, width: 960, height: 700 },
        { index: 2, indexh: 1, indexv: 1, x: 2880, y: 0, width: 960, height: 700 },
      ],
      stripWidth: 3840,
      stripHeight: 700,
      slideHeight: 700,
    },
  } as unknown as SvgDocument

  await act(async () => {
    root.render(createElement(SlidesNavigator, { editor, document: doc }))
  })

  const extentSlides = [
    { index: 0, indexh: 0, indexv: 0, id: 'title-slide', title: 'Intro', isSection: false, fragments: [] },
    { index: 1, indexh: 1, indexv: 0, id: 'sec-1', title: 'Section 1', isSection: true, fragments: [] },
    {
      index: 2,
      indexh: 1,
      indexv: 1,
      id: 'sim-slide',
      title: 'Monte Carlo',
      isSection: false,
      fragments: [
        { step: 1, title: 'Setup' },
        { step: 2, title: 'Simulation' },
      ],
    },
  ]

  await act(async () => {
    window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          type: 'tlda-deck-extent',
          shapeId: primaryId,
          width: 960,
          height: 700,
          slides: extentSlides,
        },
      }),
    )
  })

  assert.equal(
    document.querySelectorAll('.slides-outline-row--fragment').length,
    0,
    'SlidesNavigator outline wheel omits child fragment rows',
  )
  const slide2Btn = document.querySelector<HTMLButtonElement>('.slides-outline-row--slide[data-slide-index="2"]')!
  assert.ok(slide2Btn, 'slide 2 button rendered in SlidesNavigator outline wheel')
  assert.equal(slide2Btn.querySelector('.slides-outline-label')?.textContent, 'Monte Carlo')

  const navLintDot = document.querySelector<HTMLElement>('[data-outline-lint-dot="2"]')
  assert.ok(navLintDot, 'SlidesNavigator wires useSlideLintIndicators to render 6px dot on flagged slide')
  assert.equal(navLintDot.getAttribute('data-severity'), 'forbidden')
  assert.equal(navLintDot.getAttribute('title'), 'title-wrap: title wraps onto two lines')
  assert.equal(document.querySelector('[data-outline-lint-dot="0"]'), null)
  assert.equal(document.querySelector('[data-outline-lint-dot="1"]'), null)

  messages.length = 0
  await act(async () => {
    slide2Btn.click()
  })

  assert.ok(
    messages.some(m => m.type === 'tlda-slide-goto' && m.indexh === 1 && m.indexv === 1),
    'SlidesNavigator posts tlda-slide-goto on slide row click-to-jump',
  )
  assert.equal(slide2Btn.getAttribute('data-active'), 'true', 'slide 2 row becomes active on click-to-jump')

  // Report stepping partway through slide 2's fragments (step 1 of 2)
  await act(async () => {
    window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          type: 'tlda-fragment-state',
          shapeId: primaryId,
          indexh: 1,
          indexv: 1,
          current: 1,
          total: 2,
        },
      }),
    )
  })
  assert.equal(slide2Btn.getAttribute('data-active'), 'true', 'slide 2 row stays active partway through fragments')
  assert.equal(slide2Btn.querySelector('.slides-outline-fragment-progress')?.textContent, '1/2')

  messages.length = 0
  await act(async () => {
    slide2Btn.click()
  })
  assert.ok(
    messages.some(m => m.type === 'tlda-fragment-goto' && m.indexh === 1 && m.indexv === 1 && m.current === 0),
    'tapping current slide row rewinds its fragments to 0',
  )
  assert.equal(slide2Btn.getAttribute('data-active'), 'true')
  assert.equal(slide2Btn.querySelector('.slides-outline-fragment-progress'), null)

  // ClassroomDeckNavigator
  await act(async () => {
    root.render(
      createElement(ClassroomDeckNavigator, {
        editor,
        shapeId: primaryId,
        documentKey: 'classroom-deck',
      }),
    )
  })
  await act(async () => {
    window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          type: 'tlda-deck-extent',
          shapeId: primaryId,
          width: 960,
          height: 700,
          slides: extentSlides,
        },
      }),
    )
  })

  assert.equal(
    document.querySelectorAll('.slides-outline-row--fragment').length,
    0,
    'ClassroomDeckNavigator outline wheel omits child fragment rows',
  )
  const classroomSlide2 = document.querySelector<HTMLButtonElement>(
    '.slides-outline-row--slide[data-slide-index="2"]',
  )!
  assert.ok(classroomSlide2, 'ClassroomDeckNavigator renders slide-title rows')
  assert.equal(classroomSlide2.querySelector('.slides-outline-label')?.textContent, 'Monte Carlo')
  assert.equal(
    document.querySelectorAll('[data-outline-lint-dot]').length,
    0,
    'ClassroomDeckNavigator never renders authoring lint dots (§3.1)',
  )

  messages.length = 0
  await act(async () => {
    classroomSlide2.click()
  })
  assert.ok(
    messages.some(m => m.type === 'tlda-slide-goto' && m.indexh === 1 && m.indexv === 1),
    'ClassroomDeckNavigator posts tlda-slide-goto on slide row click',
  )
  assert.equal(classroomSlide2.getAttribute('data-active'), 'true')

  await act(async () => {
    window.dispatchEvent(
      new dom.window.MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          type: 'tlda-fragment-state',
          shapeId: primaryId,
          indexh: 1,
          indexv: 1,
          current: 1,
          total: 2,
        },
      }),
    )
  })
  assert.equal(classroomSlide2.getAttribute('data-active'), 'true')
  assert.equal(classroomSlide2.querySelector('.slides-outline-fragment-progress')?.textContent, '1/2')
})

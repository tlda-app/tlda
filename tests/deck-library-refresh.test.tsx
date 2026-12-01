import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import type { FleetDeckLibraryShape } from '../src/shapes/FleetDeckLibraryShape'

declare global {
  var libraryBuildSignal: (signal: { phase: string }) => void
}

// Keep the real Library, parser, copy extraction, and frame addressing. Substitute
// only its surrounding editor/services so pending source reads can be controlled.
const substitutes: Record<string, string> = {
  '/src/sourceSlideHover.ts': 'export const showAnySlidePreview = async () => { globalThis.libraryOpenOrder.push("preview"); return true }',
  '/src/shapes/fleet-maximize.ts': 'export const restoreFleetPanel = () => globalThis.libraryOpenOrder.push("restore")',
  '/src/linearizeDeckExport.ts': `export const WALK_VERSION = 19; export const viewerGround = () => undefined;
    export const collectDeckLinear = async (_url, opts) => {
      if (globalThis.holdPicture) await globalThis.holdPicture()
      const frames = []
      for (const slide of opts.captureSlideMap) {
        const frame = { slideId: slide.id, pngBase64: btoa('picture-' + (++globalThis.pictureSequence) + slide.id),
          clip: { width: opts.captureSlidePngs.pixelWidth, height: 300 }, sourceBoxes: [] }
        frames.push(frame)
        await opts.onFrame(frame)
      }
      return { frames }
    }`,
  '/src/wm/editor-host-bridge.ts': 'export const getMainEditor = () => globalThis.libraryEditor',
  '/src/historyStore.ts': 'export const fetchShadowVersions = async () => []; export const fetchSourceRevisions = async () => []',
  '/src/fleet/useProjectPreambleMacros.ts': 'const macros = {}; export const useProjectPreambleMacros = () => macros',
  '/src/preferences.ts': 'export const subscribePref = () => () => {}',
  '/src/readabilityProfile.ts': 'export const readabilityStyleVars = () => ({})',
  '/src/katexMacros.ts': 'export const getActiveMacros = () => ({})',
  '/src/shapes/FleetPanelChrome.tsx': 'export const FleetPanelButtonGroup = () => null',
  '/src/shapes/fleet-layout-plan.ts': 'export const isTwoMarginLayoutShape = () => false',
}
registerHooks({
  load(url, context, next) {
    if (url.includes('/node_modules/tldraw/')) return {
      format: 'module', shortCircuit: true,
      source: 'export const stopEventPropagation = e => e.stopPropagation(); export const useEditor = () => globalThis.libraryEditor',
    }
    const entry = Object.entries(substitutes).find(([suffix]) => url.endsWith(suffix))
    if (entry) return { format: 'module', shortCircuit: true, source: entry[1] }
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return next(url, context)
  },
})

test('Library keeps unchanged previews through pending refreshes and refreshes changed rendered slides', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    DOMParser: dom.window.DOMParser, IS_REACT_ACT_ENVIRONMENT: true,
    libraryEditor: { getCurrentPageShapes: () => [{ type: 'html-page', props: { source: 'decks/lesson.qmd' } }] },
  })
  const pendingSizes = new Set<() => void>()
  const observedSizes = new Set<() => void>()
  let geometryReads = 0
  let displayedWidth = 240
  Object.assign(globalThis, {
    pictureSequence: 0,
    ResizeObserver: class {
      constructor(readonly callback: () => void) {}
      observe(element: HTMLElement) {
        element.getBoundingClientRect = () => { geometryReads++; return { width: displayedWidth } as DOMRect }
        observedSizes.add(this.callback)
        pendingSizes.add(this.callback)
      }
      disconnect() { observedSizes.delete(this.callback); pendingSizes.delete(this.callback) }
    },
    IntersectionObserver: class {
      constructor(readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe() { this.callback([{ isIntersecting: true }]) }
      disconnect() {}
    },
  })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { ProjectContext } = await import('../src/PanelContext')
  const { FleetDeckLibraryComponent } = await import('../src/shapes/FleetDeckLibraryShape')
  const { SlidePicture } = await import('../src/SlidePicture')
  const { dispatchSignalDirect } = await import('../src/useYjsSync')
  let signalTime = Date.now()
  globalThis.libraryBuildSignal = signal => dispatchSignalDirect('signal:build-progress', { ...signal, timestamp: ++signalTime })
  const openOrder: string[] = []
  Object.assign(globalThis, { libraryOpenOrder: openOrder, holdPicture: null })
  const innerHtml = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML')!
  let richTextWrites = 0
  Object.defineProperty(dom.window.Element.prototype, 'innerHTML', {
    ...innerHtml,
    set(value) {
      if (this.className?.includes?.('fleet-deck-library-')) richTextWrites++
      innerHtml.set!.call(this, value)
    },
  })
  // Speaker notes: the Library's rich text, now that a tile's only title is its picture's.
  let source = '## First {#first .library}\n\n- First point\n\n::: {.notes}\nSay it *plainly*.\n:::\n\n## Second {#second .library}\n\n- Second point\n'
  let firstHtml = '<h2>First</h2><p>First point</p>'
  let secondHtml = '<h2>Second</h2><p>Second point</p>'
  let pending: ((response: Response) => void) | undefined
  let holdSource = false
  let buildId = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = String(input)
    if (url.endsWith('/api/projects')) return Response.json({ projects: [] })
    if (url.includes('/source/') || url.includes('/history/shadow/source')) {
      if (holdSource) return new Promise(resolve => { pending = resolve })
      if (url.includes('/history/shadow/source')) return Response.json({ content: source, version: 'recorded' })
      return new Response(source, { headers: { 'X-TLDA-Source-Revision': 'initial' } })
    }
    if (url.endsWith('/page-info.json')) return Response.json([{ file: 'decks/lesson.html', build: { buildId: `build-${buildId}`, sourceRevision: 'initial' }, slides: [] }])
    if (url.startsWith('/docs/')) return new Response(
      `<div class="reveal"><div class="slides"><section id="first" class="library">${firstHtml}</section><section id="second" class="library">${secondHtml}</section></div></div>`,
    )
    throw new Error(`Unexpected fetch ${url}`)
  }
  const root = createRoot(document.getElementById('root')!)
  const shape: FleetDeckLibraryShape = {
    id: 'shape:library', typeName: 'shape', type: 'fleet-deck-library', parentId: 'page:page',
    x: 0, y: 0, rotation: 0, index: 'a1' as FleetDeckLibraryShape['index'],
    isLocked: false, opacity: 1, meta: {},
    props: { w: 600, h: 600, layout: 'tiles', showNotes: true, userId: 'reader', deviceId: 'device' },
  }
  const render = async (sourceRevision = '') => {
    await act(async () => {
      root.render(createElement(ProjectContext.Provider, { value: { projectName: 'lesson', pages: [] } },
        createElement(FleetDeckLibraryComponent, { shape: { ...shape, props: { ...shape.props, sourceRevision } } })))
    })
  }
  const frames = () => Array.from(document.querySelectorAll<HTMLImageElement>('.slide-picture img'))
  const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => {
    const deliveries = [...pendingSizes]
    pendingSizes.clear()
    for (const deliver of deliveries) deliver()
    await new Promise(resolve => setTimeout(resolve, 5))
  }) }
  const build = async () => {
    await act(async () => { buildId++; globalThis.libraryBuildSignal({ phase: 'done' }) })
  }
  const finishSource = async () => {
    assert.ok(pending, 'source request is held')
    await act(async () => pending!(new Response(source, { headers: { 'X-TLDA-Source-Revision': 'next' } })))
    pending = undefined
  }
  try {
    await render()
    assert.equal(geometryReads, 0, 'mounting pictures must not synchronously force geometry reads')
    assert.equal(observedSizes.size, 2, 'both pictures wait for initial resize delivery')
    await settle()
    const initial = frames()
    assert.equal(initial.length, 2)
    assert.equal(initial[0].width, 480, 'initial resize delivery captures at twice the displayed width')
    displayedWidth = 251
    for (const deliver of observedSizes) pendingSizes.add(deliver)
    await settle()
    assert.equal(initial[0].width, 512, 'later resize preserves two-times sizing rounded to 16 pixels')
    assert.equal(frames()[0], initial[0], 'resizing keeps the image element')
    assert.ok(geometryReads > 0, 'positive control: resize delivery measures actual displayed geometry')
    assert.ok(richTextWrites > 0, 'positive control: Library notes write HTML on mount')
    richTextWrites = 0
    await render()
    assert.equal(richTextWrites, 0, 'parent renders do not reparse unchanged Library text')
    assert.equal(document.querySelectorAll('iframe').length, 0, 'tiles retain no interactive frames')
    holdSource = true
    await build()
    assert.deepEqual(frames(), initial, 'pending refresh must not unmount either iframe')
    assert.doesNotMatch(document.body.textContent!, /Loading library/)
    await finishSource()
    assert.deepEqual(frames(), initial, 'identical source/rendered content keeps both frames')

    source = source.replace('First point', 'Changed point')
    firstHtml = firstHtml.replace('First point', 'Changed point')
    await build()
    await finishSource()
    const changed = frames()
    assert.equal(changed[0], initial[0], 'an updated PNG replaces pixels without replacing the image element')
    assert.equal(changed[1], initial[1], 'neighbouring unchanged slide must survive')

    await settle()
    const secondPicture = frames()[1].src
    secondHtml = secondHtml.replace('Second point', 'Computed result: 42')
    await build()
    await finishSource()
    await settle()
    assert.notEqual(frames()[1].src, secondPicture, 'a new build invalidates pictures even with unchanged QMD')
    assert.equal(frames()[0], changed[0])

    const oldPicture = frames()[0].src
    // Both the Library and an independent outline/viewer consumer start their
    // local epoch at zero after publication while no component is mounted.
    await act(async () => root.render(null))
    holdSource = false
    firstHtml = '<h2>First after remount</h2><p>New publication</p>'
    await build()
    let finishPicture: (() => void) | undefined
    Object.assign(globalThis, { holdPicture: () => new Promise<void>(resolve => { finishPicture = resolve }) })
    await render()
    await settle()
    assert.equal(frames()[0].dataset.pictureCurrent, 'false', 'remounted Library must not call the old build current')
    assert.equal(frames()[0].src, oldPicture, 'old pixels can remain as a placeholder')
    assert.match(document.body.textContent!, /Updating/)

    const viewerContainer = document.createElement('div')
    document.body.append(viewerContainer)
    const viewer = createRoot(viewerContainer)
    try {
      await act(async () => viewer.render(createElement(SlidePicture, {
        project: 'lesson', file: 'decks/lesson.qmd', slideId: 'first',
      })))
      await settle()
      const viewerImage = () => viewerContainer.querySelector<HTMLImageElement>('img')!
      assert.equal(viewerImage().dataset.pictureCurrent, 'false', 'independent consumer also rejects the cached old picture')
      assert.ok(finishPicture, 'new build really requires a capture')
      Object.assign(globalThis, { holdPicture: null })
      await act(async () => finishPicture!())
      await settle()
      assert.equal(frames()[0].dataset.pictureCurrent, 'true')
      assert.notEqual(frames()[0].src, oldPicture)
      assert.equal(JSON.parse(JSON.parse(frames()[0].dataset.pictureKey!)[0])[1], `build-${buildId}`)
      assert.equal(viewerImage().src, frames()[0].src, 'Library and independent consumer share the new capture')
      assert.equal(viewerImage().dataset.pictureCurrent, 'true')
    } finally { await act(async () => viewer.unmount()); viewerContainer.remove() }

    // The new Open action must reveal its viewer even from the maximized panel.
    const open = document.querySelector<HTMLButtonElement>('.fleet-deck-library-open')!
    await act(async () => open.click())
    assert.deepEqual(openOrder.splice(0), ['preview'], 'ordinary Open leaves panel geometry alone')
    document.getElementById('root')!.classList.add('fleet-maximized-panel')
    await act(async () => open.click())
    assert.deepEqual(openOrder.splice(0), ['restore', 'preview'], 'maximized Open restores before opening the existing viewer')
    document.getElementById('root')!.classList.remove('fleet-maximized-panel')

    holdSource = true
    await render('build-abcdef0')
    assert.equal(frames().length, 0, 'revision switches retain the existing loading behavior')
    assert.match(document.body.textContent!, /Loading library/)
    assert.ok(pending)
    const scheduled = new Map<number, () => void>()
    const delays: number[] = []
    const originalSetTimeout = window.setTimeout
    const originalClearTimeout = window.clearTimeout
    let timerId = 10000
    window.setTimeout = ((fn: () => void, delay: number) => {
      delays.push(delay)
      scheduled.set(++timerId, fn)
      return timerId
    }) as typeof window.setTimeout
    window.clearTimeout = id => { scheduled.delete(id!) }
    try {
      await act(async () => pending!(new Response('', { status: 502 })))
      assert.match(document.body.textContent!, /HTTP 502/, 'source failure stays visible during backoff')
      assert.equal(scheduled.size, 1, 'a failed source read schedules recovery without needing a build')
      assert.ok(delays[0] >= 1000 && delays[0] <= 5000, 'first retry uses a short backoff')
      const retry = scheduled.values().next().value!
      scheduled.clear()
      holdSource = false
      await act(async () => retry())
      await settle()
      assert.equal(frames().length, 2, 'the Library returns after the server recovers')
      assert.doesNotMatch(document.body.textContent!, /HTTP 502/)
      assert.equal(scheduled.size, 0, 'success stops retrying')

      holdSource = true
      await build()
      await act(async () => pending!(new Response('', { status: 502 })))
      assert.equal(scheduled.size, 1)
      await render('build-fedcba0')
      assert.equal(scheduled.size, 0, 'changing revision cancels the old retry')
      await act(async () => pending!(new Response('', { status: 502 })))
      assert.equal(scheduled.size, 1)
      await act(async () => root.unmount())
      assert.equal(scheduled.size, 0, 'unmount cancels the retry')
      assert.equal(observedSizes.size, 0, 'unmount disconnects picture sizing')
    } finally {
      window.setTimeout = originalSetTimeout
      window.clearTimeout = originalClearTimeout
    }
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    Object.defineProperty(dom.window.Element.prototype, 'innerHTML', innerHtml)
    dom.window.close()
  }
})

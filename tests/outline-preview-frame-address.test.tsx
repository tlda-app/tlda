// Component-to-resolver regression controls, not a served-browser acceptance.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })
registerHooks({
  load(url, context, next) {
    const stub = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
    if (url.endsWith('/src/fleet/fleet-data.mjs')) return stub(`
      export const getDeviceId = () => 'device'; export const getHumanId = () => 'reader';
      export const isDeviceReady = () => true;
    `)
    if (url.endsWith('/src/wm/annotation-viewer-surface.ts')) return stub(`
      export const requests = [];
      export const dispatchManagedAnnotationViewerRequest = request => requests.push(request);
      export const dispatchManagedAnnotationViewerHide = () => {};
    `)
    // jsdom has no canvas layout. Supply its measured box only; keep the
    // component, live-slide selection, URL parser and frame resolver real.
    if (url.endsWith('/src/htmlSourceAnchors.ts')) return stub(`
      export const htmlDocumentHasSourceFile = () => false;
      export const htmlMarkedElementNear = doc => doc.querySelector('section');
      export const htmlSlideCanvasBox = shape => ({
        shapeId: shape.id, x: 0, y: 0, w: 800, h: 600,
        indexh: 0, indexv: 0, id: 'steps', title: 'Steps'
      });
    `)
    if (url.endsWith('/src/fleet/useProjectPreambleMacros.ts')) return stub('export const useProjectPreambleMacros = () => ({})')
    if (url.endsWith('/src/SlidePicture.tsx')) return stub('export const SlidePicture = () => null')
    if (/\.css(?:\?raw)?$/.test(url)) return stub('export default ""')
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.invalid/?project=deck', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Window: dom.window.Window,
  DOMParser: dom.window.DOMParser, localStorage: dom.window.localStorage,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
})
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
Object.assign(dom.window, { __TLDA_CONFIG__: {
  name: 'test', pages: 'store', basePath: '/', licenseKey: '',
  database: { http: 'https://example.test', ws: 'wss://example.test' },
  store: { http: 'https://example.test', ws: 'wss://example.test' },
} })
dom.window.HTMLElement.prototype.scrollIntoView = () => {}

const React = await import('react')
Object.assign(globalThis, { React })
const { act } = React
const { createRoot } = await import('react-dom/client')
const { DeckOutlinePreviewFace } = await import('../src/shapes/DeckOutlinePreviewFace')
const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
const { placeStep } = await import('../src/slideFramePlace')
const { requests } = await import('../src/wm/annotation-viewer-surface') as unknown as { requests: any[] }

// The real outline parser must derive step 0 and step 1 from this stack.
const source = (library: boolean) => `## Steps {#steps${library ? ' .library' : ''}}

:::: {.r-stack}
::: {.fragment .fade-out fragment-index=0}
Base text
:::
::: {.fragment .fade-in fragment-index=0}
Revealed text
:::
::::
`

for (const library of [false, true]) {
  test(`${library ? 'Library' : 'unmounted deck'}: heading, base and positive reveal reach the actual frame resolver`, async () => {
    const fetches: string[] = []
    globalThis.fetch = (async (url: string) => {
      fetches.push(url)
      return new Response(`<div class="reveal"><div class="slides"><section id="steps"${library ? ' class="library"' : ''}><h2>Steps</h2><div class="fragment fade-out" data-fragment-index="0">Base text</div><div class="fragment fade-in" data-fragment-index="0">Revealed text</div></section></div></div>`)
    }) as typeof fetch
    const root = createRoot(document.getElementById('root')!)
    try {
      await act(async () => root.render(React.createElement(DeckOutlinePreviewFace, {
        projectName: 'deck', sourceFile: 'deck.qmd', source: source(library), editorState: null,
        depth: 3, showNotes: false, activeLine: 5, writable: true,
        onEscape() {}, onEnterEditAtLine() {}, onToggleLockLine() {}, onJumpToDeckLine() {},
      })))
      const icons = [...document.querySelectorAll('.fleet-outline-preview-peek')]
      assert.equal(icons.length, 3, 'heading and two parsed stack frames')
      for (const [index, step] of [0, 0, 1].entries()) {
        requests.length = 0
        await act(async () => {
          icons[index].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
          await new Promise(resolve => setTimeout(resolve, 30))
        })
        assert.equal(requests.length, 1, `frame ${index} opens a viewer`)
        assert.deepEqual(requests[0].frame.place, { kind: 'slide', slideId: 'steps', ...(step ? { frame: 2 } : {}) })
        assert.deepEqual(requests[0].frame.at, { indexh: 0, indexv: 0 })
        assert.equal(placeStep(requests[0].frame.place, null), step, 'the viewer resolves the requested reveal step')
        assert.equal(Boolean(requests[0].frame.library), library)
        assert.equal(requests[0].frame.href, `https://tlda.invalid/docs/deck/deck.html#steps${step ? ':frame-2' : ''}`)
      }
      assert.deepEqual(fetches, Array(3).fill('/docs/deck/deck.html'))
    } finally { await act(async () => root.unmount()) }
  })
}

test('ordinary live slide keeps its canvas target and fragment step without fetching', async () => {
  const shape = { id: 'shape:deck', type: 'html-page', props: { source: 'deck.qmd', url: '/docs/deck/deck.html?_tldaDeck=1' } }
  Object.assign(dom.window, { __tldraw_editor__: { getCurrentPageShapes: () => [shape] } })
  htmlIframeElements.set(shape.id, { contentDocument: dom.window.document } as HTMLIFrameElement)
  globalThis.fetch = async () => { assert.fail('live slide must not fetch a fallback') }
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => root.render(React.createElement(DeckOutlinePreviewFace, {
      projectName: 'deck', sourceFile: 'deck.qmd', source: source(false), editorState: null,
      depth: 3, showNotes: false, activeLine: 5, writable: true,
      onEscape() {}, onEnterEditAtLine() {}, onToggleLockLine() {}, onJumpToDeckLine() {},
    })))
    const icons = [...document.querySelectorAll('.fleet-outline-preview-peek')]
    for (const [index, step] of [null, 0, 1].entries()) {
      requests.length = 0
      await act(async () => {
        icons[index].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 30))
      })
      assert.equal(requests.length, 1)
      assert.deepEqual(requests[0].deckPlace, { shapeId: shape.id, indexh: 0, indexv: 0, step })
      assert.equal(requests[0].frame, undefined)
    }
  } finally {
    await act(async () => root.unmount())
    htmlIframeElements.delete(shape.id)
    Object.assign(dom.window, { __tldraw_editor__: null })
  }
})

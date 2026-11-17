// Slide pictures in the outline and the 👁 viewer (Skip, 2026-11-17).
// - The Preview face's Pictures toggle, off by default, puts each built slide's
//   picture under its title, like a storyboard; clicking one goes to that slide.
// - The 👁 slide preview does not use them: a picture has every fragment shown and
//   not the viewer's theme or step, so it flashed a different-looking slide before
//   the live one (post-deploy check, 2026-11-17).
// SlidePicture is app-perf-astra's component and is tested there; here it is a
// stand-in that records what it was asked to show.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

const importers = new Set<string>()
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    if (resolved.url.endsWith('/src/SlidePicture.tsx') && context.parentURL) importers.add(context.parentURL)
    return resolved
  },
  load(url, context, next) {
    if (url.endsWith('/src/SlidePicture.tsx')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import { createElement } from 'react'
          export function SlidePicture({ slideId, documentPath, onClick }) {
            return createElement('div', { className: 'slide-picture', 'data-slide-id': slideId, 'data-path': documentPath || '', onClick })
          }
        `,
      }
    }
    if (url.endsWith('/src/sourceSlideHover.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const deckPageRoutes = () => []
          export const deckSlides = () => []
          export const slideForId = () => null
          export const slideForSourceLine = () => null
          export const showSlide = () => {}
          export const showAnySlidePreview = () => {}
          export const hideSlide = () => {}
          export const hideSlideUnlessIntoViewer = () => {}
          export const goToDeckPlace = () => {}
        `,
      }
    }
    if (url.endsWith('/src/fleet/useProjectPreambleMacros.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const useProjectPreambleMacros = () => ({})' }
    }
    if (/\.css(?:\?raw)?$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default ""' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.invalid/?project=deck', pretendToBeVisual: true })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  },
})
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Window: dom.window.Window,
  localStorage: dom.window.localStorage, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
})
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

const React = await import('react')
Object.assign(globalThis, { React })
const { act } = React
const { createRoot } = await import('react-dom/client')

const deck = '# Section\n\n## First slide {#first}\n\n- a bullet\n\n## Parked slide {#parked .library}\n\n- old\n\n## Second slide {#second}\n\n- more\n'

async function renderFace(showPictures: boolean | undefined, jumps: number[]) {
  const { DeckOutlinePreviewFace } = await import('../src/shapes/DeckOutlinePreviewFace')
  const root = createRoot(document.getElementById('root')!)
  await act(async () => {
    root.render(React.createElement(DeckOutlinePreviewFace, {
      projectName: 'deck', sourceFile: 'decks/deck.qmd', source: deck, editorState: null, depth: 2,
      showNotes: false, ...(showPictures === undefined ? {} : { showPictures }), activeLine: 1, writable: true,
      onEscape: () => {}, onEnterEditAtLine: () => {}, onToggleLockLine: () => {}, onJumpToDeckLine: line => jumps.push(line),
    }))
  })
  return root
}

test('Pictures off by default: the outline is as it was', async () => {
  const root = await renderFace(undefined, [])
  try {
    assert.equal(document.querySelectorAll('.slide-picture').length, 0)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Pictures on: each built slide shows its picture, and clicking one goes to that slide', async () => {
  const jumps: number[] = []
  const root = await renderFace(true, jumps)
  try {
    const pictures = [...document.querySelectorAll<HTMLElement>('.slide-picture')]
    assert.deepEqual(pictures.map(p => p.dataset.slideId), ['first', 'second'], 'one per built slide; a .library slide has none')
    await act(async () => { pictures[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    assert.deepEqual(jumps, [deck.split('\n').findIndex(line => line.startsWith('## Second slide')) + 1], 'the deck goes to the clicked slide')
  } finally {
    await act(async () => root.unmount())
  }
})

test('the 👁 slide preview asks for no picture: it shows the live slide alone', async () => {
  await import('../src/overlays/AnnotationViewer')
  assert.deepEqual([...importers].filter(url => url.includes('/src/overlays/')), [], 'nothing in the viewer imports SlidePicture')
})

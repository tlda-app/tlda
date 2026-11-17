// Slide pictures in the outline and the 👁 viewer (Skip, 2026-11-17).
// - The Preview face's Pictures toggle, off by default, puts each built slide's
//   picture under its title, like a storyboard; clicking one goes to that slide.
// - The 👁 viewer shows the slide's picture at once and keeps it until its own
//   live deck frame reports the slide ready.
// SlidePicture is app-perf-astra's component and is tested there; here it is a
// stand-in that records what it was asked to show.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

registerHooks({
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

test('the viewer picks the picture of the slide it shows', async () => {
  const { viewerPictureFor } = await import('../src/overlays/viewerPicture')
  const deckUrl = (id: string) => id === 'shape:deck' ? '/docs/deck/decks/deck.html?_tldaReload=3' : undefined
  const base = 'https://tlda.invalid/'
  assert.deepEqual(
    viewerPictureFor({ deckPlace: { shapeId: 'shape:deck', indexh: 2, indexv: 0, step: null, slideId: 'second' } }, deckUrl, base),
    { documentPath: '/docs/deck/decks/deck.html', slideId: 'second' },
    'a canvas deck slide: by the deck page, without its reload token',
  )
  assert.deepEqual(
    viewerPictureFor({ frame: { mode: 'slide', path: '/docs/other/talk.html?_tldaLibrary=1', href: '', at: null, place: { kind: 'slide', slideId: 'intro' } } }, deckUrl, base),
    { documentPath: '/docs/other/talk.html', slideId: 'intro' },
    'a deck frame from another project or build',
  )
  assert.equal(viewerPictureFor({ deckPlace: { shapeId: 'shape:deck', indexh: 2, indexv: 0, step: null } }, deckUrl, base), null, 'no slide id, no picture')
  assert.equal(viewerPictureFor({ frame: { mode: 'section', path: '/docs/x/ch.html', href: '', at: null, place: { kind: 'slide', slideId: 'h' } } }, deckUrl, base), null, 'a page section is not a slide')
  assert.equal(viewerPictureFor(null, deckUrl, base), null)
})

test('the picture stays until a frame inside the viewer reports its slide ready', async () => {
  const { useLiveFrameReady } = await import('../src/overlays/viewerPicture')
  const outside = document.createElement('iframe')
  document.body.appendChild(outside)
  const states: boolean[] = []
  let inside: HTMLIFrameElement | null = null
  function Viewer({ picture }: { picture: { documentPath: string; slideId: string } | null }) {
    const wrap = React.useRef<HTMLDivElement>(null)
    states.push(useLiveFrameReady(picture, wrap))
    return React.createElement('div', { ref: wrap }, React.createElement('iframe', { ref: (el: HTMLIFrameElement | null) => { inside = el } }))
  }
  const root = createRoot(document.getElementById('root')!)
  const picture = { documentPath: '/docs/deck/decks/deck.html', slideId: 'second' }
  const report = (from: Window) => act(async () => {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-slide-ready', shapeId: 'shape:deck' }, source: from }))
  })
  try {
    await act(async () => root.render(React.createElement(Viewer, { picture })))
    assert.equal(states.at(-1), false)
    await report(outside.contentWindow!)
    assert.equal(states.at(-1), false, 'the canvas deck reporting under the same shape id does not count')
    await report(inside!.contentWindow!)
    assert.equal(states.at(-1), true, 'the viewer\'s own frame does')
    await act(async () => root.render(React.createElement(Viewer, { picture: { ...picture, slideId: 'first' } })))
    assert.equal(states.at(-1), false, 'a new slide waits for its own report')
  } finally {
    await act(async () => root.unmount())
  }
})

// A deck frame as the viewer holds it: same origin, Reveal on its current slide.
function makeDeck(frame: HTMLIFrameElement) {
  const section = frame.contentDocument!.createElement('section')
  frame.contentDocument!.body.appendChild(section)
  Object.assign(frame.contentWindow!, { Reveal: { getCurrentSlide: () => section, getIndices: () => ({ h: 2, v: 0 }) } })
}

test('a frame that was ready before the viewer listened still clears the picture', async () => {
  const { useLiveFrameReady } = await import('../src/overlays/viewerPicture')
  const states: boolean[] = []
  const wrapEl = document.createElement('div')
  const frame = document.createElement('iframe')
  wrapEl.appendChild(frame)
  document.body.appendChild(wrapEl)
  makeDeck(frame) // its slide-ready message went out before anything listened
  function Viewer({ picture }: { picture: { documentPath: string; slideId: string } }) {
    const wrap = React.useRef<HTMLElement | null>(wrapEl)
    states.push(useLiveFrameReady(picture, wrap))
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  const picture = { documentPath: '/docs/deck/decks/deck.html', slideId: 'second' }
  try {
    await act(async () => root.render(React.createElement(Viewer, { picture })))
    assert.equal(states.at(-1), true, 'the frame already shows its slide')
    await act(async () => root.render(React.createElement(Viewer, { picture: { ...picture } })))
    assert.equal(states.at(-1), true, 'the same slide in a fresh object does not bring the picture back')
  } finally {
    await act(async () => root.unmount())
    wrapEl.remove()
  }
})

test('a frame that becomes the deck after mount clears the picture when it loads', async () => {
  const { useLiveFrameReady } = await import('../src/overlays/viewerPicture')
  const states: boolean[] = []
  const wrapEl = document.createElement('div')
  const frame = document.createElement('iframe')
  wrapEl.appendChild(frame)
  document.body.appendChild(wrapEl)
  function Viewer({ picture }: { picture: { documentPath: string; slideId: string } }) {
    const wrap = React.useRef<HTMLElement | null>(wrapEl)
    states.push(useLiveFrameReady(picture, wrap))
    return null
  }
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => root.render(React.createElement(Viewer, { picture: { documentPath: '/docs/deck/decks/deck.html', slideId: 'second' } })))
    assert.equal(states.at(-1), false, 'a blank frame is not the slide')
    makeDeck(frame)
    await act(async () => { frame.dispatchEvent(new dom.window.Event('load')) })
    assert.equal(states.at(-1), true)
  } finally {
    await act(async () => root.unmount())
    wrapEl.remove()
  }
})

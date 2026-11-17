// Nothing pops up because the pointer passed over a row. In the source
// editor's Raw and Outline faces and in its Preview face, the slide preview
// opens from a small icon on the slide's row: resting on the icon or clicking
// it. Passing over the rest of the row shows nothing.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/sourceSlideHover.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const shown = []
          export const deckPageRoutes = () => []
          export const deckSlides = () => []
          export const slideForId = () => null
          export const slideForSourceLine = () => null
          export const showSlide = (...args) => { shown.push(['slide', ...args]) }
          export const showAnySlidePreview = (...args) => { shown.push(['href', ...args]) }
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

const dom = new JSDOM('<!doctype html><div id="host"></div><div id="root"></div>', { url: 'https://tlda.invalid/?project=deck', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Window: dom.window.Window,
  localStorage: dom.window.localStorage, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
})

Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  },
})
// jsdom has no layout; the face scrolls its active row into view.
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })

const hover = await import('../src/sourceSlideHover') as unknown as { shown: unknown[][] }
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const mouse = (type: string, target: Element) => target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: type !== 'mouseenter' && type !== 'mouseleave' }))

const deck = '# Section\n\n## First slide\n\n- a bullet\n- another bullet\n\n## Second slide\n\n- more\n'

test('Raw and Outline: the preview opens from the heading icon, not from the line', async () => {
  const { EditorState, RangeSetBuilder } = await import('@codemirror/state')
  const { Decoration, EditorView, ViewPlugin, WidgetType } = await import('@codemirror/view')
  const { parseDeckOutline } = await import('../shared/deck-outline.mjs')
  const { deckSlideHref } = await import('../src/deckOutlineSources')
  const sourceSlideHover = await import('../src/sourceSlideHover')
  const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('const SLIDE_PEEK_SETTLE_MS')
  const end = source.indexOf('// R chunks start folded', start)
  assert.ok(start >= 0 && end > start, 'the editor\'s slide peek is found')
  assert.doesNotMatch(source, /slideHover\(/, 'no resting-on-a-line hover remains in the editor')
  const body = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const deps = {
    EditorView, Decoration, ViewPlugin, WidgetType, RangeSetBuilder, parseDeckOutline, deckSlideHref,
    slideForSourceLine: sourceSlideHover.slideForSourceLine, showSlide: sourceSlideHover.showSlide,
    showAnySlidePreview: sourceSlideHover.showAnySlidePreview, hideSlide: sourceSlideHover.hideSlide,
    hideSlideUnlessIntoViewer: sourceSlideHover.hideSlideUnlessIntoViewer,
  }
  const slidePeek = new Function(...Object.keys(deps), `${body}; return slidePeek`)(...Object.values(deps))
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc: deck, extensions: [slidePeek(() => 'decks/deck.qmd', () => 'deck')] }),
  })
  try {
    const lines = [...view.contentDOM.querySelectorAll('.cm-line')]
    const withIcon = lines.filter(line => line.querySelector('.cm-slide-peek')).map(line => line.textContent?.replace('👁', ''))
    assert.deepEqual(withIcon, ['# Section', '## First slide', '## Second slide'], 'an icon on each section and slide heading only')

    hover.shown.length = 0
    for (const line of lines) {
      mouse('mouseover', line)
      mouse('mousemove', line)
    }
    await settle(1000)
    assert.deepEqual(hover.shown, [], 'passing over the lines shows nothing')

    const icon = lines[2].querySelector('.cm-slide-peek')!
    mouse('mouseenter', icon)
    await settle(400)
    assert.equal(hover.shown.length, 1, 'resting on the icon shows the slide')
    assert.match(String(hover.shown[0][1]), /first-slide/)
    mouse('mouseleave', icon)

    hover.shown.length = 0
    const second = view.contentDOM.querySelectorAll('.cm-slide-peek')[2]
    mouse('click', second)
    await settle(50)
    assert.equal(hover.shown.length, 1, 'clicking the icon shows the slide at once')
    assert.match(String(hover.shown[0][1]), /second-slide/)
    assert.equal(view.state.selection.main.head, 0, 'clicking the icon does not move the cursor')
  } finally {
    view.destroy()
  }
})

test('Preview: the preview opens from the row icon, not from the row', async () => {
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const { DeckOutlinePreviewFace } = await import('../src/shapes/DeckOutlinePreviewFace')
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => {
      root.render(React.createElement(DeckOutlinePreviewFace, {
        projectName: 'deck', sourceFile: 'decks/deck.qmd', source: deck, editorState: null, depth: 3,
        showNotes: false, activeLine: 1, writable: true,
        onEscape: () => {}, onEnterEditAtLine: () => {}, onToggleLockLine: () => {}, onJumpToDeckLine: () => {},
      }))
    })
    const rows = [...document.querySelectorAll('.fleet-outline-preview-slide-head, .fleet-outline-preview-beat-row')]
    assert.ok(rows.length >= 4, `slide and beat rows render (${rows.length})`)

    hover.shown.length = 0
    for (const row of rows) {
      mouse('mouseover', row)
      for (const child of row.querySelectorAll('*')) if (!child.closest('.fleet-outline-preview-peek')) mouse('mouseover', child)
    }
    await settle(500)
    assert.deepEqual(hover.shown, [], 'passing over the rows shows nothing')

    const icons = [...document.querySelectorAll('.fleet-outline-preview-slide-head .fleet-outline-preview-peek')]
    assert.equal(icons.length, 2, 'each slide row has one preview icon')
    await act(async () => { mouse('mouseover', icons[0]) })
    await settle(400)
    assert.equal(hover.shown.length, 1, 'resting on the icon shows the slide')
    assert.match(String(hover.shown[0][1]), /first-slide/)

    hover.shown.length = 0
    await act(async () => { icons[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(50)
    assert.equal(hover.shown.length, 1, 'clicking the icon shows the slide at once')
    assert.match(String(hover.shown[0][1]), /second-slide/)
  } finally {
    await act(async () => root.unmount())
  }
})

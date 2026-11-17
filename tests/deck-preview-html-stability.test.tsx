import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const substitutes: Record<string, string> = {
  '/src/fleet/useProjectPreambleMacros.ts': 'const macros = {}; export const useProjectPreambleMacros = () => macros',
  '/src/katexMacros.ts': 'export const getActiveMacros = () => ({})',
  '/src/sourceSlideHover.ts': `export const deckPageRoutes = () => []; export const deckSlides = () => [];
    export const hideSlide = () => {}; export const hideSlideUnlessIntoViewer = () => {};
    export const showAnySlidePreview = () => {}; export const showSlide = () => {};
    export const slideForId = () => null; export const slideForSourceLine = () => null`,
  '/src/shapes/source-editor-lock.ts': 'export const getHeadingLocks = () => []',
}
registerHooks({
  load(url, context, next) {
    if (url.includes('/node_modules/tldraw/')) return {
      format: 'module', shortCircuit: true, source: 'export const stopEventPropagation = e => e.stopPropagation()',
    }
    const entry = Object.entries(substitutes).find(([suffix]) => url.endsWith(suffix))
    if (entry) return { format: 'module', shortCircuit: true, source: entry[1] }
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return next(url, context)
  },
})

test('Preview moves its active row without reparsing unchanged rich text, and still renders changed source', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { DeckOutlinePreviewFace } = await import('../src/shapes/DeckOutlinePreviewFace')
  const { createOutlineRichHtmlRenderer } = await import('../src/deckOutlineRichText')
  const firstRenderer = createOutlineRichHtmlRenderer({ '\\answer': 'x' })
  const firstHtml = firstRenderer('Answer $\\answer$')
  assert.equal(firstRenderer('Answer $\\answer$'), firstHtml, 'identical rendering input keeps its prop object')
  assert.notEqual(createOutlineRichHtmlRenderer({ '\\answer': 'y' })('Answer $\\answer$').__html, firstHtml.__html,
    'changed macros change the rendered math')
  assert.match(createOutlineRichHtmlRenderer({}, 'Answer')('Answer').__html, /<mark/, 'search highlights remain an input')
  const descriptor = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'innerHTML')!
  let writes = 0
  Object.defineProperty(dom.window.Element.prototype, 'innerHTML', {
    ...descriptor,
    set(value) {
      if (this.className?.includes?.('fleet-outline-preview-')) writes++
      descriptor.set!.call(this, value)
    },
  })
  const root = createRoot(document.getElementById('root')!)
  const source = '# Section\n\n## First\n\n- A **bold** point with $x^2$.\n\n## Second\n\n- Other point\n'
  const render = async (activeLine: number, text = source) => act(async () => {
    root.render(createElement(DeckOutlinePreviewFace, {
      projectName: 'lesson', sourceFile: 'deck.qmd', source: text,
      editorState: null, depth: 3, showNotes: true, activeLine, writable: true,
      onEscape() {}, onEnterEditAtLine() {}, onToggleLockLine() {}, onJumpToDeckLine() {},
    }))
  })
  try {
    await render(3)
    assert.ok(writes > 0, 'positive control: the real component writes rich HTML on mount')
    assert.ok(document.querySelector('.katex'), 'math remains rendered')
    const before = document.querySelector('.fleet-outline-preview-beat-text')!.firstChild
    writes = 0
    await render(7)
    assert.ok(document.querySelector('[data-preview-line="7"].is-active'))
    assert.equal(writes, 0, 'moving the active row must not reset unchanged innerHTML')
    assert.equal(document.querySelector('.fleet-outline-preview-beat-text')!.firstChild, before)
    await render(7, source.replace('Other point', 'Changed point'))
    assert.match(document.body.textContent!, /Changed point/)
    assert.ok(writes > 0, 'changed source still reaches the DOM')
  } finally {
    await act(async () => root.unmount())
    Object.defineProperty(dom.window.Element.prototype, 'innerHTML', descriptor)
    dom.window.close()
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// The pill's click chain for an error with no synctex placement (a failed R
// chunk in a .qmd): synctex places nothing -> the manifest page whose source is
// the error's file -> createDocCardBeside. The three collaborators at the edges
// are replaced by stubs that record their calls; buildErrorPlace runs for real.
const stub = (name: string) => `data:text/javascript,${encodeURIComponent(
  `export const ${name} = (...args) => globalThis.__pillStubs.${name}(...args)`,
)}`
const STUBS: Record<string, string> = {
  '/src/docviewReference.ts': stub('showBuildErrorInReferenceDocviews'),
  '/src/shapes/InlineDocShape.tsx': stub('createDocCardBeside'),
  '/src/loaders/documentFormatLoader.ts': stub('fetchDocumentManifest'),
}
// src/logger.ts binds console.warn when it loads, so capture before any import.
const warnings: unknown[][] = []
const consoleWarn = console.warn
console.warn = (...args: unknown[]) => { warnings.push(args); consoleWarn(...args) }

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    const hit = Object.keys(STUBS).find(path => resolved.url.endsWith(path))
    return hit ? { url: STUBS[hit], shortCircuit: true } : resolved
  },
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
  },
})

type Calls = { shown: unknown[][]; cards: unknown[][]; manifests: string[] }

async function renderPill(t: test.TestContext, errors: object[], manifest: () => Promise<unknown>) {
  const calls: Calls = { shown: [], cards: [], manifests: [] }
  Object.assign(globalThis, { __pillStubs: {
    showBuildErrorInReferenceDocviews: async (...args: unknown[]) => { calls.shown.push(args); return false },
    createDocCardBeside: (...args: unknown[]) => { calls.cards.push(args) },
    fetchDocumentManifest: async (base: string) => { calls.manifests.push(base); return manifest() },
  } })
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: clearTimeout, IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext } = await import('tldraw')
  const { ProjectContext } = await import('../src/PanelContext')
  const { BuildErrorPill } = await import('../src/pills/BuildErrorPill')
  const editor = { store: {
    get: () => ({ props: { errorsJson: JSON.stringify(errors) } }),
    listen: () => () => {},
  } }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  await act(async () => root.render(
    createElement(EditorContext.Provider, { value: editor as unknown as import('tldraw').Editor },
      createElement(ProjectContext.Provider, { value: { projectName: 'deck' } as never }, createElement(BuildErrorPill))),
  ))
  await act(async () => (document.querySelector('.build-error-badge') as HTMLElement).click())
  const click = async () => {
    await act(async () => (document.querySelector('.build-error-item.clickable') as HTMLElement).click())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  return { calls, click }
}

const qmdError = { message: 'Quitting from deck.qmd:12-28 [load]', file: 'deck.qmd', line: 12, lineEnd: 28 }

test('a .qmd error the synctex path cannot place opens its page card at the line', async (t) => {
  const { calls, click } = await renderPill(t, [qmdError], async () => ({
    pages: [{ file: 'slides/deck.html', width: 1, height: 1, source: { file: 'slides/deck.qmd' } }],
  }))
  await click()
  assert.equal(calls.shown.length, 1, 'the synctex path is tried first')
  assert.equal(calls.manifests.length, 1)
  assert.equal(calls.cards.length, 1)
  const [, , , card] = calls.cards[0] as [unknown, DOMRect, DOMRect, { url: string; title: string; line: number; file: string }]
  assert.deepEqual(
    { title: card.title, line: card.line, file: card.file, page: card.url.endsWith('slides/deck.html') },
    { title: 'deck.qmd:12-28', line: 12, file: 'slides/deck.qmd', page: true },
  )
})

test('a manifest that cannot be read opens no card and says so in a warning', async (t) => {
  const { calls, click } = await renderPill(t, [qmdError], async () => { throw new Error('manifest 503') })
  warnings.length = 0
  await click()
  assert.equal(calls.cards.length, 0)
  const ours = warnings.filter(args => args[0] === '[build-error]')
  assert.equal(ours.length, 1, 'one warning for the failed click')
  assert.match(String(ours[0][1]), /deck\.qmd:12 opens nothing: reading the manifest/)
  assert.match(JSON.stringify(ours[0][2]), /manifest 503/)
})

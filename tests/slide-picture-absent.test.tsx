// A picture row whose slide id is not in the built deck says so. It used to
// wait on "Loading picture…" forever: on a course deck copy, "The Width of
// Normal Distributions" never built as a slide (Pandoc read its heading as
// list text), and nothing told the reader why its picture never came.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/useYjsSync.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const onBuildProgressSignal = () => () => {}' }
    }
    if (/\.css(?:\?raw)?$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default ""' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.invalid/', pretendToBeVisual: true })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
  },
})
class Observer { observe() {} disconnect() {} unobserve() {} }
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, Window: dom.window.Window,
  localStorage: dom.window.localStorage, MutationObserver: dom.window.MutationObserver,
  ResizeObserver: Observer, IntersectionObserver: Observer,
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
const { SlidePicture } = await import('../src/SlidePicture')

const deck = {
  url: '/docs/course/decks/deck.html?build=b1', identity: 'b1', sourceRevision: 'r1', width: 1290, height: 1000,
  slides: [{ index: 0, id: 'exact-guaranteed-approximate', title: 'Exact', indexh: 0, indexv: 0, library: false, sourceLine: 272 }],
  verify: async () => {},
}

async function render(slideId: string) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(SlidePicture, { project: 'course', file: 'decks/deck.qmd', slideId, deck: deck as never }))
  })
  return host
}

test('a slide id the built deck lacks reads "Not in the built deck" and names the id and the page', async () => {
  const host = await render('the-width-of-normal-distributions')
  assert.equal(host.querySelector('.slide-picture-status')?.textContent, 'Not in the built deck')
  assert.equal(host.querySelector('.slide-picture-retry')?.getAttribute('title'),
    'The built deck at /docs/course/decks/deck.html has no slide with id "the-width-of-normal-distributions".')
})

test('a slide the built deck has still waits for its picture', async () => {
  const host = await render('exact-guaranteed-approximate')
  assert.equal(host.querySelector('.slide-picture-status')?.textContent, 'Loading picture…')
  assert.equal(host.querySelector('.slide-picture-retry'), null)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { lazyModule, prefetchWhenIdle, refuseInputWhileLoading } from '../src/lazyModule'

// A math note's CodeMirror is not in the main chunk. It is fetched once the app
// is idle, so editing normally finds it loaded; if a note is edited while it is
// still loading, keys and pastes are refused rather than applied in part.

function fakeWindow(readyState: 'loading' | 'complete') {
  const idle: Array<() => void> = []
  const listeners: Record<string, Array<() => void>> = {}
  const win = {
    document: { readyState },
    requestIdleCallback: (run: () => void) => { idle.push(run); return idle.length },
    setTimeout,
    addEventListener: (type: string, run: () => void) => { (listeners[type] ||= []).push(run) },
  }
  return { win: win as unknown as Window, idle, fire: (type: string) => (listeners[type] || []).forEach(run => run()) }
}

test('a prefetch waits for the page to load and the browser to be idle', async () => {
  let calls = 0
  const lazy = lazyModule(async () => { calls += 1; return { editor: true } })
  const { win, idle, fire } = fakeWindow('loading')
  prefetchWhenIdle(lazy, win)
  assert.equal(idle.length, 0, 'nothing is scheduled before the page has loaded')
  fire('load')
  assert.equal(idle.length, 1)
  assert.equal(calls, 0, 'nothing is fetched until the browser is idle')
  idle[0]()
  await lazy.load()
  assert.equal(calls, 1)
})

test('after a prefetch, an editor is ready on its first render without loading', async () => {
  const lazy = lazyModule(async () => ({ editor: true }))
  const { win, idle } = fakeWindow('complete')
  prefetchWhenIdle(lazy, win)
  idle[0]()
  await lazy.load()

  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useLazyModule } = await import('../src/lazyModule')
  const renders: Array<unknown> = []
  function Harness() {
    renders.push(useLazyModule(lazy, true).mod)
    return null
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  await act(async () => { root.render(createElement(Harness)) })
  assert.deepEqual(renders[0], { editor: true }, 'the first render already has the editor')
  await act(async () => { root.unmount() })
})

test('a failed prefetch is dropped, so editing loads again', async () => {
  let calls = 0
  const lazy = lazyModule(async () => { calls += 1; if (calls === 1) throw new Error('chunk 404'); return { editor: true } })
  const { win, idle } = fakeWindow('complete')
  prefetchWhenIdle(lazy, win)
  idle[0]()
  await new Promise(r => setTimeout(r, 0))
  assert.equal(lazy.current(), null)
  assert.deepEqual(await lazy.load(), { editor: true })
})

test('while the editor is loading, keys and pastes are refused, not passed on or applied', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  const host = dom.window.document.getElementById('host')!
  let reachedCanvas = 0
  dom.window.document.addEventListener('keydown', () => { reachedCanvas += 1 })
  dom.window.document.addEventListener('paste', () => { reachedCanvas += 1 })
  const release = refuseInputWhileLoading(host as unknown as HTMLElement)
  assert.equal(dom.window.document.activeElement, host, 'the note holds focus while it loads')
  const key = new dom.window.KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true })
  host.dispatchEvent(key)
  const arrow = new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })
  host.dispatchEvent(arrow)
  const paste = new dom.window.Event('paste', { bubbles: true, cancelable: true })
  host.dispatchEvent(paste)
  assert.equal(key.defaultPrevented && arrow.defaultPrevented && paste.defaultPrevented, true)
  assert.equal(reachedCanvas, 0, 'no key reaches the canvas as a shortcut')

  release()
  host.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true }))
  assert.equal(reachedCanvas, 1, 'once loaded, keys flow normally again')
  assert.equal(host.hasAttribute('tabindex'), false)
})

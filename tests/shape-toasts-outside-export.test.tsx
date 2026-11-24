// Outside an image export, a shape's toast without a provider still throws.
//
// The export half (an agent's screenshot of a canvas holding these shapes
// renders with no error screen, and a toast still shows on the live canvas) is
// proven in the real app by tests/shape-export-toasts.browser.mjs. This is the
// other half: the guard excuses only the export root, so a missing provider
// anywhere else stays loud.
import assert from 'node:assert/strict'
import test from 'node:test'

test('a shape toast outside an export, without a provider, still throws; under a provider it is the provider\'s', async () => {
  // tldraw reads browser globals at module load, and starts timers and a
  // message port that would keep the run alive; note them and stop them at the end.
  const handlesBefore = new Set(process._getActiveHandles())
  const started: NodeJS.Timeout[] = []
  const realSetTimeout = globalThis.setTimeout
  const realSetInterval = globalThis.setInterval
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { const t = realSetTimeout(...args); started.push(t); return t }) as typeof setTimeout
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { const t = realSetInterval(...args); started.push(t); return t }) as typeof setInterval
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://tlda.test/' })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0 } })
  async function stop() {
    dom.window.close()
    globalThis.setTimeout = realSetTimeout
    globalThis.setInterval = realSetInterval
    for (const t of started) { clearTimeout(t); clearInterval(t) }
    await new Promise(resolve => realSetTimeout(resolve, 50))
    for (const handle of process._getActiveHandles()) {
      if (!handlesBefore.has(handle) && handle.constructor.name === 'MessagePort') (handle as { close(): void }).close()
    }
  }
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { TldrawUiToastsProvider } = await import('tldraw')
  const { useToasts } = await import('../src/shapes/shapeToasts.ts')

  function Probe() {
    const { addToast } = useToasts()
    return createElement('span', null, typeof addToast)
  }

  try {
    assert.throws(() => renderToStaticMarkup(createElement(Probe)), /useToasts must be used within a ToastsProvider/)
    assert.equal(renderToStaticMarkup(createElement(TldrawUiToastsProvider, null, createElement(Probe))), '<span>function</span>')
  } finally {
    await stop()
  }
})


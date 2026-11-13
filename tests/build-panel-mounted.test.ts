import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Mount the production component; only its app store/transport boundaries are
// substituted. No browser layout or authenticated HTTP acceptance is claimed.
registerHooks({ load(url, context, next) {
  const module = (source: string) => ({ format: 'module' as const, shortCircuit: true, source })
  if (url.endsWith('.css')) return module('')
  if (url.includes('/tldraw/dist') || url.includes('/tldraw/src/index')) return module('export const useEditor = () => globalThis.panelHarness.editor')
  if (/\/src\/useYjsSync\.tsx?$/.test(url)) return module(`
    export const onBuildProgressSignal = fn => { globalThis.panelHarness.progress = fn; return () => {} }
    export const onBuildQueueSignal = fn => { globalThis.panelHarness.queue = fn; return () => {} }
    export const onReloadSignal = () => () => {}
  `)
  if (url.endsWith('/src/fleet-data-adapter.ts')) return module('export const useFleetEvents = () => globalThis.panelHarness.events')
  if (url.endsWith('/src/fleet/fleet-data.mjs')) return module('export const getAgents = () => []')
  return next(url, context)
} })

test('mounted build panel exposes full diagnostics, current log link, and terminal recovery', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, {
    __TLDA_CONFIG__: {
      name: 'test',
      database: { http: '', ws: '' },
      store: { http: '', ws: '' },
      licenseKey: '',
      pages: 'store',
      basePath: '/',
    },
  })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const harness = {
    sentinel: null,
    editor: {
      getCurrentPageId: () => 'page',
      store: {
        get: () => harness.sentinel,
        listen: () => () => {},
      },
    },
    events: [] as any[], progress: (_: any) => {}, queue: (_: any) => {},
  }
  Object.assign(globalThis, { panelHarness: harness })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('null')
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { BuildProgressPill } = await import('../src/pills/BuildProgressPill')
  const root = createRoot(document.getElementById('root')!)
  const doc = { name: 'paper', pages: [] } as any
  const render = () => act(async () => root.render(createElement(BuildProgressPill, { document: doc })))
  t.after(async () => { await act(async () => root.unmount()); globalThis.fetch = originalFetch; dom.window.close() })
  harness.events = [{ timestamp: 1000, metadata: { type: 'build_result', name: 'paper', hash: 'old', buildFailed: 'Render failed',
    errors: [{ message: 'Missing input\nFull second-line cause' }], warnings: ['warning detail'], summary: 'summary detail',
    lintFindings: [{ text: 'lint detail' }], buildFiles: ['chapters/main.qmd'] } }]
  await render()
  await act(async () => (document.querySelector('.build-progress-text') as HTMLElement).click())
  const panel = () => document.querySelector('.build-queue-panel')!
  for (const value of ['Missing input', 'Full second-line cause', 'warning detail', 'summary detail', 'lint detail', 'chapters/main.qmd']) {
    assert.ok(panel().textContent!.includes(value), value)
  }
  const link = panel().querySelector('a')!
  assert.equal(link.getAttribute('href'), '/api/projects/paper/build/status')
  assert.equal(link.target, '_blank')
  assert.match(link.textContent!, /Current project/)
  await act(async () => harness.queue({ stage: 'started', revision: 'new-source', acceptSeq: 2, timestamp: 2000 }))
  assert.match(document.querySelector('.build-progress-text')!.textContent!, /building/)
  await act(async () => harness.queue({ stage: 'terminal', revision: 'new-source', acceptSeq: 2, timestamp: 3000, disposition: 'built' }))
  assert.doesNotMatch(document.querySelector('.build-progress-text')!.textContent!, /building/)
  assert.match(panel().textContent!, /idle — nothing building/)
  harness.events = [...harness.events, { timestamp: 4000, metadata: { type: 'build_result', name: 'paper', hash: 'new', summary: 'Successful rebuild' } }]
  await render()
  assert.match(panel().textContent!, /Successful rebuild/)
  assert.doesNotMatch(panel().textContent!, /Missing input/)
  await act(async () => harness.progress({ phase: 'done', detail: 'in 1s' }))
  assert.doesNotMatch(document.querySelector('.build-progress-text')!.textContent!, /compiling/)
})

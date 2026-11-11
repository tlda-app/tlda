import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Exercise the installed observer and sampler, without loading unrelated app services.
registerHooks({
  resolve(specifier, context, next) {
    const mocks: Record<string, string> = {
      'web-vitals/attribution': 'export const onCLS=()=>{},onFCP=()=>{},onINP=()=>{},onLCP=()=>{},onTTFB=()=>{}',
      './fleet/fleet-data.mjs': 'export const getFleetRuntimeSummary=()=>({})',
      './voice.mjs': 'export const getVoiceRuntimeSummary=()=>({})',
      './appShellFreshness': 'export const getAppShellFreshnessSummary=()=>({})',
      './livePerfViewer': 'export const readLivePerfViewer=()=>({id:null,name:null})',
    }
    if (mocks[specifier]) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    return next(specifier, context)
  },
})

test('long tasks remain observable after 60 events without uploading on the busy callback', async () => {
  let deliver: (list: { getEntries(): Array<{ name: string; startTime: number; duration: number }> }) => void = () => {}
  let disconnected = false
  const uploads: Blob[] = []
  const noop = () => {}
  Object.assign(globalThis, {
    window: { location: { search: '', href: 'https://example.test/' }, setInterval: () => 1, clearInterval: noop, setTimeout: noop, addEventListener: noop, removeEventListener: noop },
    localStorage: { getItem: () => null },
    document: { querySelectorAll: () => [], visibilityState: 'visible', hidden: false, hasFocus: () => true, addEventListener: noop, removeEventListener: noop },
    PerformanceObserver: class { constructor(cb: typeof deliver) { deliver = cb } observe() {} disconnect() { disconnected = true } },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { sendBeacon(_url: string, body: Blob) { uploads.push(body); return true } } })
  const { installLivePerfProbe } = await import('../src/livePerfProbe.ts')
  const editor = { store: { allRecords: () => [] }, getCamera: () => ({ x: 0, y: 0, z: 1 }), getCurrentPageId: () => 'test', getPages: () => [], getCurrentPageShapes: () => [] }
  const handle = installLivePerfProbe(
    editor as unknown as Parameters<typeof installLivePerfProbe>[0],
    { name: 'synthetic', pages: [] } as unknown as Parameters<typeof installLivePerfProbe>[1],
    'synthetic',
  )!
  for (let i = 0; i < 100; i++) deliver({ getEntries: () => [{ name: 'self', startTime: i * 100, duration: 55 + i }] })
  assert.equal(uploads.length, 0, 'observer must not serialize/upload the event ring per task')
  assert.equal(handle.readEvents().length, 80)
  assert.equal(handle.readEvents().at(-1)?.detail?.startTime, 9900)
  const local = handle.sample()
  const first = JSON.parse(await uploads[0].text()).data
  assert.deepEqual(local?.longTasks, first.longTasks, 'the existing handle exposes the same snapshot locally')
  assert.equal(first.longTasks.supported, true)
  assert.equal(first.longTasks.count, 100)
  assert.equal(first.longTasks.totalDurationMs, 10450)
  assert.equal(first.longTasks.maxDurationMs, 154)
  deliver({ getEntries: () => [{ name: 'self', startTime: 11000, duration: 250 }] })
  handle.sample()
  const second = JSON.parse(await uploads[1].text()).data
  assert.equal(second.longTasks.count, 1)
  assert.equal(second.longTasks.maxDurationMs, 250)
  handle.stop()
  assert.equal(disconnected, true)
})

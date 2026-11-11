import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// Exercise the installed observer and sampler, without loading unrelated app
// services. Live samples now travel through the logger's acknowledged queue
// (POST /api/log with a deliveryId), not sendBeacon, so the harness captures
// fetch and drives the logger's flush timer.
const CONTEXT = { tabId: 'tab-fixed', sessionId: 'session-fixed', viewer: { id: null, name: null }, automated: false, loadedSha: null }
registerHooks({
  resolve(specifier, context, next) {
    const mocks: Record<string, string> = {
      'web-vitals/attribution': 'export const onCLS=()=>{},onFCP=()=>{},onINP=()=>{},onLCP=()=>{},onTTFB=()=>{}',
      './fleet/fleet-data.mjs': 'export const getFleetRuntimeSummary=()=>({})',
      './voice.mjs': 'export const getVoiceRuntimeSummary=()=>({})',
      './appShellFreshness': 'export const getAppShellFreshnessSummary=()=>({})',
      './livePerfViewer': `export const readLivePerfViewer=()=>({id:null,name:null}); export const readPerfContext=()=>(${JSON.stringify(CONTEXT)})`,
    }
    if (mocks[specifier]) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    return next(specifier, context)
  },
})

type Batch = { deliveryId: string; entries: Array<{ ns: string; data: Record<string, any> }> }
type Deliver = (list: { getEntries(): Array<{ name: string; startTime: number; duration: number }> }) => void

const posts: Batch[] = []
let failNext = 0
const noop = () => {}
let deliver: Deliver = () => {}
let disconnected = false
let supportedEntryTypes: string[] = ['longtask']
class FakePerformanceObserver {
  static get supportedEntryTypes() { return supportedEntryTypes }
  constructor(cb: Deliver) { deliver = cb }
  observe() {}
  disconnect() { disconnected = true }
}
Object.assign(globalThis, {
  window: { location: { search: '', href: 'https://example.test/' }, setInterval: () => 1, clearInterval: noop, setTimeout: noop, addEventListener: noop, removeEventListener: noop },
  localStorage: { getItem: () => null },
  document: { querySelectorAll: () => [], visibilityState: 'visible', hidden: false, hasFocus: () => true, addEventListener: noop, removeEventListener: noop },
  PerformanceObserver: FakePerformanceObserver,
  fetch: async (_url: string, init: { body: string }) => {
    posts.push(JSON.parse(init.body))
    if (failNext > 0) { failNext -= 1; throw new Error('network down') }
    return { ok: true, status: 200 }
  },
})
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  onLine: true, userAgent: 'test',
  sendBeacon() { throw new Error('live-perf must use the acknowledged logger queue, not sendBeacon') },
} })

const editor = { store: { allRecords: () => [] }, getCamera: () => ({ x: 0, y: 0, z: 1 }), getCurrentPageId: () => 'test', getPages: () => [], getCurrentPageShapes: () => [] }
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
const livePerf = (batch: Batch) => batch.entries.filter(entry => entry.ns === 'live-perf').map(entry => entry.data)

async function install() {
  const { installLivePerfProbe } = await import('../src/livePerfProbe.ts')
  return installLivePerfProbe(
    editor as unknown as Parameters<typeof installLivePerfProbe>[0],
    { name: 'synthetic', pages: [] } as unknown as Parameters<typeof installLivePerfProbe>[1],
    'synthetic',
  )!
}

test('long tasks remain observable after 60 events without uploading on the busy callback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  posts.length = 0
  const handle = await install()
  t.mock.timers.tick(1000); await settle()
  posts.length = 0 // whatever install itself logged
  for (let i = 0; i < 100; i++) deliver({ getEntries: () => [{ name: 'self', startTime: i * 100, duration: 55 + i }] })
  t.mock.timers.tick(1000); await settle()
  assert.equal(posts.length, 0, 'observer must not serialize/upload the event ring per task')
  assert.equal(handle.readEvents().length, 80)
  assert.equal(handle.readEvents().at(-1)?.detail?.startTime, 9900)
  const local = handle.sample()
  t.mock.timers.tick(250); await settle()
  const first = livePerf(posts.at(-1)!)[0]
  assert.deepEqual(local?.longTasks, first.longTasks, 'the existing handle exposes the same snapshot locally')
  assert.equal(first.tabId, 'tab-fixed')
  assert.equal(first.sessionId, 'session-fixed')
  assert.equal(first.longTasks.supported, true)
  assert.equal(first.longTasks.count, 100)
  assert.equal(first.longTasks.totalDurationMs, 10450)
  assert.equal(first.longTasks.maxDurationMs, 154)
  deliver({ getEntries: () => [{ name: 'self', startTime: 11000, duration: 250 }] })
  handle.sample()
  t.mock.timers.tick(250); await settle()
  const second = livePerf(posts.at(-1)!)[0]
  assert.equal(second.longTasks.count, 1)
  assert.equal(second.longTasks.maxDurationMs, 250)
  handle.stop()
  assert.equal(disconnected, true)
})

test('an upload failure is retried with the same deliveryId and reported in the next sample', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const handle = await install()
  t.mock.timers.tick(1000); await settle()
  posts.length = 0
  failNext = 1
  handle.sample()
  t.mock.timers.tick(250); await settle()
  assert.equal(posts.length, 1, 'first attempt sent')
  t.mock.timers.tick(500); await settle()   // logger backoff doubles 250 -> 500
  assert.equal(posts.length, 2, 'retried after backoff')
  assert.equal(posts[1].deliveryId, posts[0].deliveryId, 'a retry is the same delivery, so a server that saw it dedups it')
  assert.deepEqual(livePerf(posts[1]), livePerf(posts[0]))
  handle.sample()
  t.mock.timers.tick(250); await settle()
  const report = livePerf(posts.at(-1)!)[0].logDelivery
  assert.ok(report.failedAttempts >= 1, `failed attempt reported: ${JSON.stringify(report)}`)
  assert.equal(report.lastError, 'network down')
  assert.ok(report.acknowledged >= 1)
  handle.stop()
})

test('a browser without longtask entries reports long tasks as unsupported, not as zero', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  supportedEntryTypes = []
  t.after(() => { supportedEntryTypes = ['longtask'] })
  const handle = await install()
  const sample = handle.sample()
  assert.equal(sample?.longTasks.supported, false)
  handle.stop()
})

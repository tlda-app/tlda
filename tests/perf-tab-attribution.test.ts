import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createClientProfileWindowHandler, clientProfileDirFor } from '../server/lib/client-profile-window-sink.mjs'

// readPerfContext is mocked over the REAL perfTabId module, so the profiler and
// the live probe must agree on one tab identity for the assertions below to pass.
const perfTabIdUrl = new URL('../src/perfTabId.ts', import.meta.url).href
registerHooks({ resolve(specifier, context, next) {
  const mocks: Record<string, string> = {
    'web-vitals/attribution': 'export const onCLS=()=>{},onFCP=()=>{},onINP=()=>{},onLCP=()=>{},onTTFB=()=>{}',
    './fleet/fleet-data.mjs': 'export const getFleetRuntimeSummary=()=>({})',
    './voice.mjs': 'export const getVoiceRuntimeSummary=()=>({})',
    './appShellFreshness': `export const getAppShellFreshnessSummary=()=>({loadedSha:'${'a'.repeat(40)}',loaded:{dirty:false}})`,
    './livePerfViewer': `import { perfTabId, perfSessionId } from '${perfTabIdUrl}'
      export const readLivePerfViewer=()=>({id:null,name:null})
      export const readPerfContext=()=>({tabId:perfTabId,sessionId:perfSessionId,viewer:{id:null,name:null},automated:false,loadedSha:'${'a'.repeat(40)}'})`,
    './cameraLink': 'export const isAutomatedBrowser=()=>false',
  }
  return mocks[specifier] ? { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true } : next(specifier, context)
} })

test('actual profile upload and live samples share a tab, retaining per-window visibility and build', async () => {
  // Every listener is kept and removed by identity, as a browser does: a fake
  // keyed only by event name lets one module's removal hide another's leak.
  type Listeners = Map<string, Set<() => void>>
  const documentEvents: Listeners = new Map()
  const windowEvents: Listeners = new Map()
  const add = (m: Listeners) => (name: string, cb: () => void) => { if (!m.has(name)) m.set(name, new Set()); m.get(name)!.add(cb) }
  const remove = (m: Listeners) => (name: string, cb: () => void) => { m.get(name)?.delete(cb); if (m.get(name)?.size === 0) m.delete(name) }
  const fire = (m: Listeners, name: string) => { for (const cb of m.get(name) || []) cb() }
  const census = (m: Listeners) => [...m].map(([name, set]) => `${name}x${set.size}`).sort()
  const uploads: Array<Record<string, unknown>> = []
  let now = 100, focused = true
  const document = {
    visibilityState: 'visible', hidden: false, hasFocus: () => focused,
    querySelectorAll: () => [],
    addEventListener: add(documentEvents),
    removeEventListener: remove(documentEvents),
  }
  class Profiler {
    sampleInterval = 12.5
    stopped = false
    async stop() { this.stopped = true; return { resources: [], frames: [], stacks: [], samples: [{ timestamp: now - 10 }, { timestamp: now }] } }
  }
  Object.assign(globalThis, {
    window: { Profiler, location: { search: '', href: 'https://example.test/?token=PRIVATE' },
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
      addEventListener: add(windowEvents),
      removeEventListener: remove(windowEvents),
    }, document, localStorage: { getItem: () => null },
    performance: { now: () => now, timeOrigin: 123456, getEntriesByType: () => [] },
    PerformanceObserver: class { observe() {} disconnect() {} },
    // Profile windows and live-perf (logger ACK queue) share fetch; only the
    // profile-window posts are the uploads this test inspects.
    fetch: async (url: string, options: { body: string }) => {
      if (String(url).includes('/api/client-profile-window')) uploads.push(JSON.parse(options.body))
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    },
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true, userAgent: 'test', sendBeacon: () => true } })
  const { installSelfProfiler } = await import('../src/selfProfiler.ts')
  // The logger and crash beacon (imported through the upload path) register
  // page-lifetime listeners at import; only the profiler's own must go on stop().
  const moduleWindowListeners = census(windowEvents)
  const profiler = installSelfProfiler()
  document.visibilityState = 'hidden'; document.hidden = true
  fire(documentEvents, 'visibilitychange')
  focused = false; fire(windowEvents, 'blur')
  now = 10100
  await profiler.cut()
  const first = uploads[0].metadata as Record<string, unknown>
  assert.equal(first.loadedSha, 'a'.repeat(40))
  assert.equal(first.sampleIntervalMs, 12.5)
  assert.equal(first.timeOriginMs, 123456)
  assert.equal(first.startedAtMs, 100)
  assert.equal(first.endedAtMs, 10100)
  assert.equal(first.startVisibility, 'visible')
  assert.equal(first.endVisibility, 'hidden')
  assert.equal(first.visibilityChanges, 1)
  assert.equal(first.focusChanges, 1)
  assert.equal(first.sampleCount, 2)
  assert.equal(uploads[0].href, undefined)
  const baseDir = mkdtempSync(join(tmpdir(), 'perf-tab-roundtrip-'))
  try {
    const handler = createClientProfileWindowHandler({ baseDir, log: {} })
    await handler({ body: uploads[0] }, { json() {}, status() { throw new Error('profile rejected') } })
    const dir = clientProfileDirFor(baseDir)
    const saved = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'))
    // The sink adds one field the producer cannot know: the cadence it derives
    // from the converted samples. Everything the producer sent must survive as is.
    const { measuredCadenceMs, ...producerFields } = saved.tlda
    assert.deepEqual(producerFields, first, 'the actual producer metadata survives the existing disk sink')
    assert.equal(measuredCadenceMs, 10, 'derived by the sink from the two samples 10 ms apart')
  } finally { rmSync(baseDir, { recursive: true, force: true }) }
  now = 20100; await profiler.cut()
  const second = uploads[1].metadata as Record<string, unknown>
  assert.equal(second.startedAtMs, 10100)
  assert.equal(second.startVisibility, 'hidden')
  assert.equal(second.visibilityChanges, 0)
  assert.equal(second.tabId, first.tabId)
  const localProfile = profiler.cpuprofiles().at(-1)?.profile as { tlda: Record<string, unknown>; samples: number[] }
  assert.equal(localProfile.tlda.tabId, first.tabId)
  assert.deepEqual(localProfile.samples, [1, 1], 'missing stacks remain root/unknown')
  profiler.stop()
  assert.equal(documentEvents.size, 0)
  assert.deepEqual(census(windowEvents), moduleWindowListeners, 'stop() removes every listener the profiler added')

  const { installLivePerfProbe } = await import('../src/livePerfProbe.ts')
  const editor = { store: { allRecords: () => [] }, getCamera: () => ({ x: 0, y: 0, z: 1 }), getCurrentPageId: () => 'test', getPages: () => [], getCurrentPageShapes: () => [] }
  const live = installLivePerfProbe(editor as unknown as Parameters<typeof installLivePerfProbe>[0],
    { name: 'test', pages: [] } as unknown as Parameters<typeof installLivePerfProbe>[1], 'test')!
  const sample = live.sample()
  assert.equal(sample?.tabId, first.tabId)
  assert.equal(uploads[0].tab, first.tabId)
  assert.notEqual(sample?.sessionId, first.tabId, 'probe lifetime remains distinct from tab identity')
  live.stop()
})

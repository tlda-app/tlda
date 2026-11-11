import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const read = file => readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
const transpile = source => ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
} }).outputText
const store = 'https://store.example.test'
const database = 'https://database.example.test'
const config = { STORE_HTTP: store, DATABASE_HTTP: database, PAGES_FROM: 'files' }
function load(file, imports, globals = {}) {
  const out = {}
  runInNewContext(transpile(read(file)), { exports: out, ...globals, require: name => {
    assert.ok(name in imports, `unmapped dependency ${file}: ${name}`)
    return imports[name]
  } })
  return out
}

// Execute the production effect callback with only canvas/react boundaries
// substituted. These are URL/activation checks, not browser acceptance.
function effect(file, marker, globals) {
  const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let selected
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0]?.getText(ast).includes(marker)) {
      assert.equal(selected, undefined, `ambiguous callback ${marker}`)
      selected = node.arguments[0].getText(ast)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(selected, marker)
  const out = {}
  runInNewContext(transpile(`exports.run = ${selected}`), { exports: out, ...globals })
  return out.run()
}

test('file-shell backend effects use their configured backend, never the static origin', async () => {
  const calls = []
  const env = {
    ...config, workshopEffects: true, AbortController,
    window: { location: { origin: 'https://pages.example.test' } },
    projectName: 'project', document: { name: 'project' }, documentRefs: [],
    tocProjectName: 'project', markProjectsKey: 'project',
    appendToken: value => value, privateCredentials: () => 'include',
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 204, json: async () => ({}) } },
    EventSource: class { constructor(url, options) { calls.push({ url, options }) } close() {} },
    handlePlaybackMessage() {}, handleDocArrived() {}, setAssociations() {}, setMarksByProject() {},
    setQueue() {}, onBuildQueueSignal: () => () => {}, getSignalReplayMs: () => 0,
    setTimeout: () => 1, clearTimeout() {},
  }
  for (const [file, marker, path, origin] of [
    ['hooks/useSyncedPlayback.ts', '/api/playback/stream', '/api/playback/stream', database],
    ['hooks/useDocAutoOpen.ts', '/api/projects/events/stream', '/api/projects/events/stream', store],
    ['overlays/SpatialWorldMap.tsx', '/document-associations', '/api/projects/project/document-associations', store],
    ['panels/TocTab.tsx', '/toc-marks', '/api/projects/project/toc-marks', store],
    ['pills/BuildProgressPill.tsx', '// Mount seed:', '/api/projects/project/signal/signal%3Abuild-queue?optional=1', store],
  ]) {
    calls.length = 0
    const cleanup = effect(file, marker, env)
    assert.equal(calls[0]?.url, origin + path, file)
    cleanup?.()
    await new Promise(resolve => setImmediate(resolve))
  }
})

test('shadow history and LiveKit probes use configured origins', async () => {
  const calls = []
  const fetch = async url => { calls.push(url); return { ok: true, json: async () => ({ configured: false }) } }
  const history = load('historyStore.ts', {
    './stores/pageUrlStore': { getPageFilename: () => 'page-1.svg' }, './activeConfig': config,
  }, { fetch })
  await history.fetchShadowTimeBounds('project')
  assert.equal(calls.pop(), store + '/api/projects/project/history/shadow/bounds')
  const live = load('livekit/liveSession.ts', { '../activeConfig': config }, { fetch })
  await live.probeLiveSessionConfig()
  assert.equal(calls.pop(), database + '/api/livekit/config')
})

test('log batches and perf samples use the configured file-shell log sink', async () => {
  const calls = []
  const timers = []
  const window = { location: { search: '' }, __TLDA_CONFIG__: {
    pages: 'files', database: { http: database },
  }, addEventListener() {} }
  const globals = { window, localStorage: { getItem: () => null }, URLSearchParams, Blob, TextEncoder,
    console: { warn() {}, info() {}, debug() {}, error() {}, log() {} },
    setTimeout: fn => { timers.push(fn); return timers.length }, clearTimeout() {},
    fetch: async url => { calls.push(url); return { ok: true } },
    navigator: { onLine: true, sendBeacon: url => { calls.push(url); return true } },
  }
  const crash = load('crashBeacon.ts', {}, globals)
  const logger = load('logger.ts', { './crashBeacon.ts': crash }, globals)
  // The logger posts asynchronously and refuses to flush while a post is in
  // flight, so each flush is allowed to finish before the next step.
  const settle = () => new Promise(resolve => setImmediate(resolve))
  logger.log.warn('routing-test', 'check')
  await timers.shift()()
  await settle()
  assert.equal(calls.pop(), database + '/api/log')
  const perf = load('livePerfUpload.ts', { './logger': logger,
    './perfTelemetry.ts': { stringifyPerfTelemetry: JSON.stringify },
  }, globals)
  perf.postLivePerf({ kind: 'routing-test' })
  await timers.shift()()
  await settle()
  assert.equal(calls.pop(), database + '/api/log')
})

test('app-shell freshness asks the configured backend in files mode', async () => {
  const calls = []
  const freshness = load('appShellFreshness.ts', {
    './logger.ts': { log: { metric() {} } }, './activeConfig': config,
  }, { window: { __TLDA_BUILD_INFO__: null },
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({ ok: true }) } },
  })
  await freshness.checkAppShellFreshness()
  assert.equal(calls.pop(), database + '/api/build-info')
})

test('single-page HTML TOC waits for its iframe outline instead of probing private project metadata files', async () => {
  const requests = []
  const outlines = []
  let outline
  const env = {
    doc: { projectName: 'private-project', format: 'html', projectPageNumber: 2, pages: [{ shapeId: 'page' }] },
    singlePageOutline: true, setTocLoaded() {}, setHeadings() {}, setHtmlToc: value => outlines.push(value), setCollapsed() {},
    getHtmlHeadingOutline: () => outline, computeRealLevelFolded: () => new Set(),
    loadLookup: async () => { requests.push('lookup.json'); return null },
    loadHtmlToc: async () => { requests.push('toc.json'); return null },
    hasSourceMapping: () => false,
  }
  effect('panels/TocTab.tsx', 'setTocLoaded(false)', env)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests, [], 'not-yet-delivered iframe outline is not permission to probe other files')
  outline = [{ id: 'exercise', title: 'Exercise', level: 2 }]
  effect('panels/TocTab.tsx', 'setTocLoaded(false)', env)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests, [])
  assert.equal(outlines.at(-1)?.[0]?.anchor, 'exercise')
})

test('HTML doc-view does not request LaTeX proof metadata; mapped documents keep their own asset origin', async () => {
  const calls = []
  const env = {
    doc: { projectName: 'project', format: 'html' },
    hasSourceMapping: doc => doc.format === 'svg', documentBase: () => store + '/docs/project/',
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({}) } },
    optionalJson: async response => response.json(), setProofInfo() {},
  }
  effect('shapes/FleetDocViewShape.tsx', 'proof-info.json', env)
  assert.deepEqual(calls, [])
  env.doc.format = 'svg'
  effect('shapes/FleetDocViewShape.tsx', 'proof-info.json', env)
  assert.ok(calls[0]?.startsWith(store + '/docs/project/proof-info.json?'))
  await new Promise(resolve => setImmediate(resolve))
})

test('student sync diagnostics and private-page copy probe stay inactive; operator keeps its probe', async () => {
  const calls = []
  for (const marker of ['sourceSyncConflicts', '/sync/health']) effect('pills/SyncErrorPill.tsx', marker, {
    workshopEffects: false, doc: { projectName: 'project' },
    fetch: url => { calls.push(url); throw new Error('unexpected student probe') },
  })
  for (const [workshopEffects, route] of [
    [false, { prefix: 'files', project: null }],
    [true, { prefix: 'files', project: 'private-project' }],
  ]) effect('SvgDocument.tsx', '/copy-live', {
    workshopEffects, isAppRoute: true, route, canCopy: true,
    fetch: url => { calls.push(url); throw new Error('unexpected copy probe') },
  })
  assert.deepEqual(calls, [])
  const cleanup = effect('SvgDocument.tsx', '/copy-live', {
    workshopEffects: true, isAppRoute: true, canCopy: true, route: { prefix: 'docs', project: 'project' },
    document: { name: 'project' }, STORE_HTTP: store, setCopyAvailable() {},
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({ available: true }) } },
  })
  assert.equal(calls[0], store + '/api/projects/project/copy-live')
  cleanup()
  await new Promise(resolve => setImmediate(resolve))
})

test('TOC metadata comes from the store for private submissions even in a files-mode StudentWork shell', async () => {
  const calls = []
  effect('panels/TocTab.tsx', 'setFetchedPageFiles({', {
    STORE_HTTP: store, tocProjectName: 'submission-a', pageFilesOverride: undefined, EMPTY_PAGE_FILES: [],
    fetch: async url => { calls.push(url); return { ok: true, json: async () => ({ pageFiles: ['homework.html'] }) } },
    setFetchedPageFiles() {},
  })
  assert.equal(calls[0], store + '/api/projects/submission-a')
  await new Promise(resolve => setImmediate(resolve))
})

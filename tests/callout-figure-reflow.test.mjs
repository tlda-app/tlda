// Source diagnostics only. Native app frames on a real course copy establish
// the defect and must establish acceptance after the reviewed runtime cut.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
// Allows the identical checks to measure an unchanged historical implementation.
const baseRef = process.env.TLDA_REFLOW_TEST_BASE_REF
const source = path => baseRef
  ? execFileSync('git', ['show', `${baseRef}:${path}`], { cwd: root, encoding: 'utf8' })
  : readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const asModule = text => import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)
const { injectBridge } = await asModule(source('server/lib/html-injector.mjs'))
const { staleFigureShapeIds } = await asModule(ts.transpileModule(source('src/shapes/figureReportInvalidation.ts'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText)

const windows = []
after(() => { for (const window of windows) window.close() })

async function bridge() {
  const dom = new JSDOM('<html><body><div class="callout"><div class="callout-collapse collapse"></div></div><figure class="figure"><img src="plot.svg"></figure></body></html>', {
    url: 'https://app.test/docs/course/chapter.html?_tldaShape=shape:page', runScripts: 'outside-only',
  })
  const { window } = dom
  windows.push(window)
  const posted = [], frames = new Map()
  let frameId = 0, y = 500
  Object.defineProperty(window, 'parent', { value: { postMessage: message => posted.push(message) } })
  window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId }
  window.cancelAnimationFrame = id => frames.delete(id)
  const img = window.document.querySelector('img')
  Object.defineProperty(img, 'offsetTop', { get: () => y })
  img.getBoundingClientRect = () => ({ x: 0, y, width: 480, height: 384 })
  Object.defineProperty(window.document.body, 'scrollHeight', { value: 2000 })
  Object.defineProperty(window.document.documentElement, 'scrollHeight', { value: 2000 })
  const script = [...injectBridge('<html><body></body></html>').matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(text => text.includes('function reportFigures()'))
  assert.ok(script, 'the generated production bridge is selected')
  window.eval(script)
  if (window.document.readyState !== 'complete') await new Promise(resolve => window.addEventListener('load', resolve))
  posted.length = 0
  return { window, posted, frames, fold: window.document.querySelector('.callout-collapse'),
    move: next => { y = next },
    flush: () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0) },
    event: (target, type) => target.dispatchEvent(new window.Event(type, { bubbles: true })) }
}

test('callout figures follow each transition frame even when total height is unchanged', async () => {
  const b = await bridge()
  b.event(b.fold, 'show.bs.collapse')
  b.fold.className = 'callout-collapse collapsing'
  b.move(600); b.flush()
  assert.equal(b.posted.at(-1)?.figures?.[0]?.offsetY, 600)
  b.move(700); b.flush()
  assert.equal(b.posted.at(-1)?.figures?.[0]?.offsetY, 700)
  b.fold.className = 'callout-collapse collapse show'
  b.event(b.fold, 'shown.bs.collapse'); b.move(750); b.flush()
  assert.equal(b.posted.at(-1)?.figures?.[0]?.offsetY, 750)
  assert.equal(b.frames.size, 0, 'no continuing frame loop after the fold settles')
})

test('fold events coalesce, close reports the final position, unrelated collapse stays outside this path', async () => {
  const b = await bridge()
  b.event(b.fold, 'hide.bs.collapse'); b.event(b.fold, 'hide.bs.collapse')
  assert.equal(b.frames.size, 1)
  b.fold.className = 'callout-collapse collapsing'; b.move(550); b.flush()
  b.fold.className = 'callout-collapse collapse'; b.event(b.fold, 'hidden.bs.collapse'); b.move(500); b.flush()
  assert.equal(b.posted.at(-1)?.figures?.[0]?.offsetY, 500)
  assert.equal(b.frames.size, 0)
  b.event(b.window.document.body, 'show.bs.collapse')
  assert.equal(b.frames.size, 0)
})

if (!globalThis.requestAnimationFrame) {
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(0), 0)
  globalThis.cancelAnimationFrame = clearTimeout
}
const handlesBefore = new Set(process._getActiveHandles())
const { createTLStore, defaultShapeUtils, BaseBoxShapeUtil, T, PageRecordType, ZERO_INDEX_KEY, createShapeId } = await import('tldraw')
const { SvgFigureShapeUtil } = await import('../src/shapes/SvgFigureShape.tsx')
const { getNetworkDiff, InMemorySyncStorage, TLSyncRoom, getTlsyncProtocolVersion } = await import('@tldraw/sync-core')
const runtimeHandles = process._getActiveHandles().filter(handle => !handlesBefore.has(handle))
after(() => { for (const handle of runtimeHandles) if (handle.constructor?.name === 'MessagePort') handle.close() })
class PageUtil extends BaseBoxShapeUtil {
  static type = 'html-page'
  static props = { w: T.number, h: T.number }
  getDefaultProps() { return { w: 1000, h: 2000 } }
  component() { return null }
  indicator() { return null }
}
let htmlSource = source('src/shapes/HtmlPageShape.tsx')
// Diagnostic counterfactual for suppressing the existing keyed-retirement Remove.
if (process.env.TLDA_REFLOW_TEST_LOCAL_RETIREMENT === '1') {
  const ordinary = 'if (stale.length > 0) editor.store.remove(stale as TLShapeId[])'
  assert.ok(htmlSource.includes(ordinary), 'counterfactual selects the actual ordinary retirement write')
  htmlSource = htmlSource.replace(ordinary, 'if (stale.length > 0) editor.store.mergeRemoteChanges(() => editor.store.remove(stale as TLShapeId[]))')
}
const start = htmlSource.indexOf("      if (e.data?.type === 'tlda-figures'")
const end = htmlSource.indexOf("      if (e.data?.type === 'tlda-mermaid-diagrams'", start)
assert.ok(start >= 0 && end > start, 'the actual production message branch is extracted')
const callback = ts.transpileModule(`return function(e) {${htmlSource.slice(start, end)}}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText
const runBranch = new Function('editor', 'shape', 'htmlFigureKeys', 'staleFigureShapeIds', 'createShapeId', 'requestAnimationFrame', callback)
const pageId = PageRecordType.createId('figure-reflow')
const shapeId = createShapeId('page')
const figId = createShapeId(`fig-${shapeId}-1`)

function view(readonly = true) {
  const store = createTLStore({ shapeUtils: [...defaultShapeUtils, PageUtil, SvgFigureShapeUtil] })
  const schema = store.schema.types.shape
  store.put([PageRecordType.create({ id: pageId, name: 'course', index: ZERO_INDEX_KEY }),
    schema.create({ id: shapeId, type: 'html-page', parentId: pageId, index: 'a1', x: 10, y: 20, props: { w: 1000, h: 2000 } })])
  const editor = { store, getCurrentPageId: () => pageId, getHighestIndexForParent: () => 'a2',
    getShapeUtil: () => new SvgFigureShapeUtil(),
    createShapes: partials => {
      if (readonly) return // The existing editor's read-only refusal.
      for (const partial of partials) store.put([schema.create({ ...partial, parentId: pageId,
        index: 'a2', props: { ...new SvgFigureShapeUtil().getDefaultProps(), ...partial.props } })])
    } }
  const report = runBranch(editor, { id: shapeId }, new Map(), staleFigureShapeIds, createShapeId, fn => fn())
  return { store, report, schema }
}
const message = (y, key = 'same') => ({ data: { type: 'tlda-figures', shapeId, figuresKey: key,
  figures: [{ svgUrl: 'https://app.test/plot.svg', offsetX: 30, offsetY: y, w: 480, h: 384, index: 1 }] } })
const nextFrame = () => new Promise(resolve => setTimeout(resolve, 10))

test('derived figures are locally created in a read-only viewer and never published; the publication instrument has a positive control', async () => {
  const v = view(), published = []
  await nextFrame()
  const stop = v.store.listen(entry => {
    if ([...Object.keys(entry.changes.added), ...Object.keys(entry.changes.updated), ...Object.keys(entry.changes.removed)].includes(figId)) published.push(entry)
  }, { source: 'user', scope: 'document' })
  v.report(message(500)); await nextFrame()
  assert.equal(v.store.get(figId)?.y, 520, 'validated local creation succeeds despite editor-level read-only refusal')
  v.report(message(700)); await nextFrame()
  assert.equal(v.store.get(figId)?.y, 720)
  assert.equal(published.length, 0, 'neither creation nor placement reaches the room')
  v.store.update(figId, record => ({ ...record, y: 800 })); await nextFrame()
  assert.ok(published.length > 0, 'ordinary real store write is detected')
  stop()
})

test('two viewers keep independent fold coordinates and explicitly unlocked positions survive reflow and membership retirement', () => {
  const a = view(false), b = view(false)
  a.report(message(500)); b.report(message(700))
  assert.equal(a.store.get(figId)?.y, 520); assert.equal(b.store.get(figId)?.y, 720)
  a.store.update(figId, record => ({ ...record, isLocked: false, x: 123, y: 456 }))
  a.report(message(900)); a.report(message(1000, 'new-membership'))
  assert.equal(a.store.get(figId)?.x, 123); assert.equal(a.store.get(figId)?.y, 456)
  assert.equal(b.store.get(figId)?.y, 720)
})

// This uses the installed room's connect/push handler and persisted snapshot.
// It diagnoses the protocol boundary; native app unlock/move/reload is still required.
async function connectedRoom(v) {
  const storage = new InMemorySyncStorage({ snapshot: { schema: v.store.schema.serialize(),
    documents: v.store.allRecords().map(state => ({ state, lastChangedClock: 0 })), documentClock: 0 } })
  const room = new TLSyncRoom({ storage, schema: v.store.schema })
  const received = []
  const socket = { isOpen: true, sendMessage: message => received.push(message), close: () => { socket.isOpen = false } }
  room.handleNewSession({ sessionId: 'writer', socket, meta: null, isReadonly: false })
  await room.handleMessage('writer', { type: 'connect', connectRequestId: 'test-connect',
    protocolVersion: getTlsyncProtocolVersion(), schema: v.store.schema.serialize(), lastServerClock: -1 })
  assert.equal(received.at(-1)?.type, 'connect', 'the real room handshake accepts the session')
  let clientClock = 0
  return { room, storage, push: diff => room.handleMessage('writer', { type: 'push', clientClock: clientClock++, diff }) }
}

test('writable figure creation publishes Put before user unlock/move Patch, which survives room snapshot reload', async () => {
  const v = view(false), r = await connectedRoom(v), published = []
  await nextFrame()
  const stop = v.store.listen(({ changes }) => {
    const diff = getNetworkDiff(changes)
    if (diff?.[figId]) published.push(diff)
  }, { source: 'user', scope: 'document' })
  try {
    v.report(message(500)); await nextFrame()
    assert.equal(published[0]?.[figId]?.[0], 'put', 'new writable figure has a full initial room record')
    await r.push(published[0])
    assert.equal(r.storage.getSnapshot().documents.find(d => d.state.id === figId)?.state.y, 520)
    v.report(message(700)); await nextFrame()
    assert.equal(v.store.get(figId)?.y, 720)
    assert.equal(published.length, 1, 'derived reflow never publishes a room position')
    v.store.update(figId, record => ({ ...record, isLocked: false, x: 123, y: 456 })); await nextFrame()
    assert.equal(published[1]?.[figId]?.[0], 'patch')
    await r.push(published[1])
    const reloaded = view(false)
    reloaded.store.mergeRemoteChanges(() => reloaded.store.put(r.storage.getSnapshot().documents.map(d => d.state)))
    reloaded.report(message(900, 'reload'))
    assert.equal(reloaded.store.get(figId)?.isLocked, false)
    assert.equal(reloaded.store.get(figId)?.x, 123)
    assert.equal(reloaded.store.get(figId)?.y, 456, 'room reload and first keyed report retain the user placement')
  } finally { stop(); r.room.close() }
})

test('protocol counterfactual: local-only creation followed by user Patch is discarded by a room missing that figure', async () => {
  const v = view(), r = await connectedRoom(v), published = []
  await nextFrame()
  const stop = v.store.listen(({ changes }) => {
    const diff = getNetworkDiff(changes)
    if (diff?.[figId]) published.push(diff)
  }, { source: 'user', scope: 'document' })
  try {
    v.report(message(500)); await nextFrame()
    assert.equal(published.length, 0, 'read-only fallback creates locally without an initial Put')
    // Deliberate ordinary-store write is the protocol control, not a permitted reader gesture.
    v.store.update(figId, record => ({ ...record, isLocked: false, x: 123, y: 456 })); await nextFrame()
    assert.equal(published[0]?.[figId]?.[0], 'patch')
    await r.push(published[0])
    assert.equal(r.storage.getSnapshot().documents.some(d => d.state.id === figId), false,
      'actual missing-record Patch is discarded; the preceding Put is necessary')
  } finally { stop(); r.room.close() }
})

test('keyed membership publishes retirement of omitted locked indices, replaces reassigned content, and preserves unlocked room records', async () => {
  const v = view(false), r = await connectedRoom(v), published = []
  const omittedId = createShapeId(`fig-${shapeId}-2`), userId = createShapeId(`fig-${shapeId}-3`)
  const figure = (index, name) => ({ ...message(500).data.figures[0], index, svgUrl: `https://app.test/${name}.svg` })
  const report = (key, figures) => v.report({ data: { ...message(500, key).data, figures } })
  let pushed = 0
  await nextFrame()
  const stop = v.store.listen(({ changes }) => {
    const diff = getNetworkDiff(changes)
    if (diff) published.push(diff)
  }, { source: 'user', scope: 'document' })
  const flush = async () => {
    await nextFrame()
    while (pushed < published.length) await r.push(published[pushed++])
  }
  const roomRecords = () => Object.fromEntries(r.storage.getSnapshot().documents.map(d => [d.state.id, d.state]))
  try {
    report('old-document', [figure(1, 'old'), figure(2, 'omitted'), figure(3, 'user')]); await flush()
    assert.ok(roomRecords()[omittedId], 'the old locked index really exists in the room')
    v.store.update(userId, record => ({ ...record, isLocked: false, x: 123, y: 456 })); await flush()
    report('new-document', [figure(1, 'replacement')]); await flush()
    assert.ok(published.some(diff => diff[omittedId]?.[0] === 'remove'), 'membership retirement publishes the existing Remove operation')
    const saved = roomRecords()
    assert.equal(saved[omittedId], undefined, 'omitted locked index is absent in persisted room state')
    assert.equal(saved[figId]?.props.svgUrl, 'https://app.test/replacement.svg', 'reassigned index carries the current document content')
    assert.equal(saved[userId]?.isLocked, false)
    assert.equal(saved[userId]?.x, 123); assert.equal(saved[userId]?.y, 456)
    const reloaded = view(false)
    reloaded.store.mergeRemoteChanges(() => reloaded.store.put(Object.values(saved)))
    reloaded.report({ data: { ...message(500, 'new-document').data, figures: [figure(1, 'replacement')] } })
    assert.equal(reloaded.store.get(omittedId), undefined)
    assert.equal(reloaded.store.get(figId)?.props.svgUrl, 'https://app.test/replacement.svg')
    assert.equal(reloaded.store.get(userId)?.x, 123); assert.equal(reloaded.store.get(userId)?.y, 456)
  } finally { stop(); r.room.close() }
})

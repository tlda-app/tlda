import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { classifyCanvasPointerForSourceTrack, createSourceCameraTrackScheduler } from '../src/sourceCursorTracking.ts'

// Run the component's actual tracking effect with controlled browser events.
// Its expensive reader-position read is counted, including idle interval ticks.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('shape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let effect: ts.Node | undefined
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect'
    && node.arguments[0]?.getText(ast).includes('const scheduler = createSourceCameraTrackScheduler')) effect = node.arguments[0]
  ts.forEachChild(node, visit)
}
visit(ast)
assert.ok(effect)

test('source tracking is idle without input, follows camera and real frame changes, and releases listeners', async () => {
  const intervals = new Map<number, () => void>(), timers = new Map<number, () => void>()
  const listeners = new Map<string, Set<(event: any) => void>>()
  let nextId = 0, reads = 0, fragment = 0, camera = { x: 0, y: 0, z: 1 }
  let storeChange: (() => void) | null = null
  const frameWindow = {}
  const frames = new Map([['shape:deck', { contentWindow: frameWindow }]])
  const mainEditor = {
    getCamera: () => camera,
    store: { listen(fn: () => void) { storeChange = fn; return () => { storeChange = null } } },
  }
  const window = {
    __tldraw_editor__: mainEditor,
    setInterval(fn: () => void) { intervals.set(++nextId, fn); return nextId },
    clearInterval(id: number) { intervals.delete(id) },
    requestAnimationFrame(fn: () => void) { timers.set(++nextId, fn); return nextId },
    cancelAnimationFrame(id: number) { timers.delete(id) },
    addEventListener(name: string, fn: (event: any) => void) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name)!.add(fn)
    },
    removeEventListener(name: string, fn: (event: any) => void) { listeners.get(name)?.delete(fn) },
  }
  let tracked: any = { file: 'deck.qmd', line: null, anchored: false }
  const context = {
    window, doc: { projectName: 'lesson' }, editor: mainEditor,
    loadLookup: async () => null, lookupRef: { current: null }, htmlIframeElements: frames,
    lastReaderKeyRef: { current: null }, lastReaderPartsRef: { current: null },
    readerPositionKey: () => { reads++; return JSON.stringify([camera, fragment]) },
    cameraKeyOf: (value: unknown) => JSON.stringify(value), cameraIsAppMade: () => false,
    deckFragmentsByShape: () => new Map([['shape:deck', String(fragment)]]),
    motionRef: { current: 'follow' }, cmViewRef: { current: null }, statusRef: { current: 'saved' },
    sourceScrollUntilRef: { current: 0 }, sourceDrivenPositionRef: { current: null },
    sourceAnchorForViewport: () => ({ file: 'deck.qmd', line: 10 + fragment, source: 'html-page', anchored: true }),
    htmlSourceAnchorForViewport: () => null, setSourceSplit() {}, sourceSplitForAnchor() {},
    shouldReuseTrackedSourceAnchor: () => false, setTrackedAnchor: (fn: (prev: any) => any) => { tracked = fn(tracked) },
    SOURCE_TRACK_LINE_THRESHOLD: 2, SOURCE_TRACK_INTERVAL_MS: 250,
    createSourceCameraTrackScheduler: (options: any) => createSourceCameraTrackScheduler({ ...options,
      setTimer(fn) { timers.set(++nextId, fn); return nextId }, clearTimer(id) { timers.delete(id) },
    }),
  }
  const js = ts.transpileModule(`return (${effect!.getText(ast)})();`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const cleanup = new Function(...Object.keys(context), js)(...Object.values(context))
  const flush = () => { const batch = [...timers.values()]; timers.clear(); batch.forEach(fn => fn()) }
  const message = (type: string, source: object = frameWindow) => {
    for (const fn of listeners.get('message') || []) fn({ data: { type, shapeId: 'shape:deck' }, source })
    flush()
  }
  try {
    await Promise.resolve()
    flush()
    assert.ok(reads > 0, 'initial tracking runs')
    const initial = reads
    for (let tick = 0; tick < 160; tick++) for (const fn of intervals.values()) fn()
    assert.equal(reads, initial, '40 seconds without input must do no repeated fragment DOM reads')
    assert.equal(intervals.size, 0, 'there is no source-position polling timer')
    camera = { x: 0, y: -100, z: 1 }
    storeChange!()
    flush()
    assert.equal(reads, initial + 1, 'camera navigation still tracks after settling')
    fragment++
    message('tlda-fragment-state', {})
    assert.equal(reads, initial + 1, 'a thumbnail or staging frame cannot move the editor')
    message('tlda-fragment-state')
    assert.equal(tracked.line, 11, 'the visible deck fragment follows through to the source anchor')
    assert.equal(reads, initial + 2)
    camera = { ...camera, z: 1.5 }
    storeChange!()
    flush()
    assert.equal(reads, initial + 3, 'zoom reaches the same tracking path as pan')
    for (const type of ['tlda-slide-ready', 'tlda-headings', 'tlda-deck-extent']) {
      const before = reads
      message(type)
      assert.equal(reads, before + 1, `${type} retries anchor resolution for a late frame`)
    }
  } finally { cleanup() }
  assert.equal([...listeners.values()].reduce((n, set) => n + set.size, 0), 0)
  assert.equal(storeChange, null)
  assert.equal(timers.size, 0)
})

test('classifyCanvasPointerForSourceTrack skips drags, pan mode, wheel scroll, and HUD hover', () => {
  const editorNode = { contains: (node: unknown) => node === insideEditor }
  const insideEditor = { closest: () => null }
  const hudTarget = { closest: (sel: string) => (sel.includes('.fleet-hud-wrap') ? {} : null) }
  const canvasTarget = { closest: () => null }
  const idleDoc = {
    body: { classList: { contains: () => false } },
    documentElement: { classList: { contains: () => false } },
  }
  const panDoc = {
    body: { classList: { contains: (c: string) => c === 'tlda-pan-mode' } },
    documentElement: { classList: { contains: () => false } },
  }
  const scrollDoc = {
    body: { classList: { contains: () => false } },
    documentElement: { classList: { contains: (c: string) => c === 'is-scrolling' } },
  }

  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 0, target: canvasTarget as any }, editorNode, idleDoc), 'track')
  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 0, target: insideEditor as any }, editorNode, idleDoc), 'ignore')
  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 1, target: canvasTarget as any }, editorNode, idleDoc), 'ignore')
  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 0, target: canvasTarget as any }, editorNode, panDoc), 'ignore')
  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 0, target: canvasTarget as any }, editorNode, scrollDoc), 'ignore')
  assert.equal(classifyCanvasPointerForSourceTrack({ buttons: 0, target: hudTarget as any }, editorNode, idleDoc), 'clear')
})

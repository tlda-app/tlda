/** Actual sticky component/session, tldraw input and playback; loopback delivery.
 * DOM layout, microphone hardware and physical pen acceptance are not tested. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { JSDOM } from 'jsdom'
import ts from 'typescript'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
const dom = new JSDOM('<!doctype html><body><div id="editor"></div><div id="react"></div></body>', { pretendToBeVisual: true, url: 'https://example.test' })
for (const key of ['window', 'document', 'localStorage', 'sessionStorage', 'location', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'DOMParser', 'XMLSerializer', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
Object.defineProperty(navigator, 'onLine', { value: false })
Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const intervals = new Set()
const originalInterval = globalThis.setInterval
globalThis.setInterval = (...args) => { const timer = originalInterval(...args); timer.unref(); intervals.add(timer); return timer }
let mediaRequests = 0
Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => { mediaRequests++; throw new Error('Synthetic microphone refusal') } } })
let feedback
const delivered = []
const requests = []
const server = createServer(async (req, res) => {
  requests.push(req.url)
  let body = ''
  for await (const chunk of req) body += chunk
  if (req.method === 'POST' && !req.url.endsWith('/audio')) {
    const meta = JSON.parse(body); delivered.push(meta)
    writeFileSync(join(feedback.recordings, `${meta.id}.json`), body)
  }
  res.setHeader('content-type', 'application/json'); res.end('{}')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
window.__TLDA_CONFIG__ = { name: 'test', database: { http: base, ws: base.replace('http:', 'ws:') }, store: { http: base, ws: base.replace('http:', 'ws:') }, pages: 'store', basePath: '/', licenseKey: '' }
const td = await import('tldraw')
const session = await import('../src/sticky/stickySession')
const recorder = await import('../src/recording/recorder')
const outbox = await import('../src/recording/draftOutbox')
const geometry = await import('../src/sticky/stickyGeometry')
const { PlaybackEngine } = await import('../src/recording/playbackEngine')
const { harness, SOLUTIONS, BOOK_ROOM } = await import('./helpers/classroom-return-harness.mjs')
const { studentOverlayRoomId } = await import('../shared/classroom-rooms.mjs')
const { installSolutionMarking } = await import('../src/classroom/solutionMarking')
const { saveMarking } = await import('../src/classroom/saveMarking')
const { htmlSnapshotProps } = await import('../shared/shapes/html-snapshot-schema.mjs')
const { avStickyProps } = await import('../shared/shapes/av-sticky-schema.mjs')
class SnapshotUtil extends td.BaseBoxShapeUtil { static type = 'html-snapshot'; static props = htmlSnapshotProps; getDefaultProps() { return {} } }
class StickyUtil extends td.BaseBoxShapeUtil { static type = 'av-sticky'; static props = avStickyProps; getDefaultProps() { return {} } }
const shapeUtils = [...td.defaultShapeUtils, SnapshotUtil, StickyUtil]
const newEditor = () => new td.Editor({ store: td.createTLStore({ shapeUtils }), shapeUtils, bindingUtils: td.defaultBindingUtils,
  tools: [...td.defaultTools, ...td.defaultShapeTools], getContainer: () => document.getElementById('editor'), initialState: 'draw' })
// Execute the real component, replacing only module loading (CSS is not a Node
// module). React hooks, session, recorder, outbox, editor and HTTP remain real.
const source = readFileSync(new URL('../src/sticky/StickyBar.tsx', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('StickyBar.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const functions = parsed.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(parsed).replace(/^export /, '')).join('\n')
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.None } }).outputText
const importedNames = new Set(['React', ...parsed.statements.filter(ts.isImportDeclaration).flatMap(statement =>
  statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
    ? statement.importClause.namedBindings.elements.filter(binding => !binding.isTypeOnly).map(binding => binding.name.text) : [])])
const dependencies = Object.fromEntries(Object.entries({ React, ...React, ...td, ...session, ...recorder, ...outbox, ...geometry, formatTimecode: String })
  .filter(([key]) => importedNames.has(key)))
const component = text => new Function(...Object.keys(dependencies), compile(`${text}\nreturn StickyBar`))(...Object.values(dependencies))
const StickyBar = component(functions)
const recordingOnly = functions.replace('const candidate = token || marks ?', 'const candidate = token ?')
assert.notEqual(recordingOnly, functions, 'countercase must actually remove ink-first placement')
const RecordingOnlyStickyBar = component(recordingOnly)
const settle = async () => { await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) }) }

test('ordinary ink wraps as zero-duration feedback and replays its final state without Record', async () => {
  feedback = await harness({ students: ['ana', 'bo'] })
  const room = studentOverlayRoomId(BOOK_ROOM, feedback.instructorId)
  const editor = newEditor()
  let root = createRoot(document.getElementById('react'))
  try {
    const seed = ['Solution exr-a', 'Ana'].map((label, index) => ({ id: td.createShapeId(), type: 'html-snapshot', x: index * 300, y: 0,
      props: { w: 280, h: 200, cssW: 280, cssH: 200, html: `<p>${label}</p>`, label } }))
    document.body.insertAdjacentHTML('beforeend', '<div id="exr-a" class="callout-exercise">Question</div><div class="callout-solution"><div class="callout-header">Solution</div></div>')
    let navigation
    const picked = []
    installSolutionMarking(document, { answersFor: async () => ['ana', 'bo'].map(name => ({ studentId: `qtm285:${name}`, displayName: name, contentRef: name, load: async () => document.createElement('div') })),
      onContext: (_id, nav) => { navigation = nav }, onPick: (_id, answer) => picked.push(answer.studentId), canSelectStudent: session.saveSticky })
    document.querySelector('.tlda-marking-pick-button').click()
    await navigation.step(1)
    assert.deepEqual(picked, ['qtm285:ana'])
    await session.startSticky(SOLUTIONS, { record: false, seed, seedFrom: editor, inMine: true,
      marks: { assignmentId: 'hw1', studentId: 'qtm285:ana', problemId: 'ans-exr-a', studentName: 'Ana' } })
    await React.act(async () => root.render(React.createElement(RecordingOnlyStickyBar, { roomId: BOOK_ROOM, documentEditor: editor, targetEditor: editor,
      targetRoomId: room, mineEditor: editor, mineRoomId: room, targetMine: () => editor.updateInstanceState({ isReadonly: false }), readerRole: 'instructor' })))
    assert.ok(seed.every(shape => !editor.getShape(shape.id)), 'a recording-only layer cannot expose the copies before Record')
    await React.act(async () => root.unmount())
    session.endStickySession()
    await settle()
    root = createRoot(document.getElementById('react'))
    await session.startSticky(SOLUTIONS, { record: false, seed, seedFrom: editor, inMine: true,
      marks: { assignmentId: 'hw1', studentId: 'qtm285:ana', problemId: 'ans-exr-a', studentName: 'Ana' } })
    await React.act(async () => root.render(React.createElement(StickyBar, { roomId: BOOK_ROOM, documentEditor: editor, targetEditor: editor,
      targetRoomId: room, mineEditor: editor, mineRoomId: room, targetMine: () => editor.updateInstanceState({ isReadonly: false }), readerRole: 'instructor' })))
    assert.equal(session.getStickySession().status, 'writing')
    assert.equal(mediaRequests, 0)
    assert.ok(seed.every(shape => editor.getShape(shape.id)), 'solution and answer are present before recording')
    for (const [tool, y] of [['draw', 70], ['highlight', 110]]) {
      editor.setCurrentTool(tool)
      for (const [name, x] of [['pointer_down', 340], ['pointer_move', 380], ['pointer_up', 400]]) {
        editor.dispatch({ type: 'pointer', name, target: 'canvas', point: new td.Vec(x, y, .5), pointerId: 1, button: 0, isPen: true,
          shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false })
        editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
      }
    }
    await settle()
    const marks = editor.getCurrentPageShapes().filter(shape => ['draw', 'highlight'].includes(shape.type))
    assert.deepEqual(marks.map(shape => shape.type).sort(), ['draw', 'highlight'])
    let saved
    await React.act(async () => { saved = navigation.saveAndNext('qtm285:ana', () => saveMarking({
      save: session.saveSticky, hasSavedMarking: () => editor.getCurrentPageShapes().some(shape => shape.type === 'av-sticky'),
      grade: async () => { const response = await feedback.request('/assignments/hw1/submissions/qtm285%3Aana/grade', 'instructor', {}); assert.equal(response.status, 200) },
    })) })
    for (let i = 0; i < 30 && session.getStickySession().status !== 'idle'; i++) await settle()
    assert.equal(session.getStickySession().status, 'idle', session.getStickySession().error ?? '')
    await saved
    assert.deepEqual(picked, ['qtm285:ana', 'qtm285:bo'], 'next stays on the same problem across students')
    assert.equal(feedback.status('ana'), 'graded')
    assert.equal(mediaRequests, 0, 'saving ordinary marks never requests media')
    assert.equal(delivered.length, 1)
    const take = delivered[0]
    assert.equal(take.duration_ms, 0)
    assert.equal(take.audioMime, '')
    assert.equal(requests.some(url => url.endsWith('/audio')), false)
    const wrapped = editor.getCurrentPageShapes().find(shape => shape.type === 'av-sticky')
    assert.ok(wrapped)
    assert.equal(wrapped.props.recordingId, take.id)
    assert.equal(wrapped.meta.marks.studentId, 'qtm285:ana')
    const returned = await feedback.request('/assignments/hw1/submissions/qtm285%3Aana/return-sticky', 'instructor', { problemId: 'ans-exr-a', bookRoomId: BOOK_ROOM, sticky: wrapped })
    const result = await returned.json()
    assert.equal(returned.status, 200, JSON.stringify(result))
    const studentTake = JSON.parse(readFileSync(join(feedback.recordings, `${result.returnedSticky.recordingId}.json`), 'utf8'))
    assert.deepEqual(studentTake.events, take.events)
    assert.equal(studentTake.duration_ms, 0)
    assert.ok(marks.every(shape => !editor.getShape(shape.id)), 'acknowledged wrapper replaces loose ink')
    const player = newEditor()
    try {
      const engine = new PlaybackEngine(player, studentTake.events)
      engine.enter(); engine.seek(studentTake.duration_ms)
      assert.ok([...seed, ...marks].every(shape => player.getShape(shape.id)), 'resting final state contains both callouts and all marks')
      engine.exit()
    } finally { player.dispose() }
  } finally {
    await React.act(async () => root.unmount())
    session.endStickySession()
    editor.dispose()
    await feedback.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    for (const timer of intervals) clearInterval(timer)
    globalThis.setInterval = originalInterval
    dom.window.close()
  }
})

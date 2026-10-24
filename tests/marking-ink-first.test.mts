/** Actual sticky component/session, tldraw input and playback; loopback delivery.
 * DOM layout, microphone hardware and physical pen acceptance are not tested. */
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { createPortal } from 'react-dom'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { JSDOM } from 'jsdom'
import ts from 'typescript'
import { unzipSync, strFromU8 } from 'fflate'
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

test('two complete eighteen-problem ink-only assignments return final marked states, one problem across students at a time', async () => {
  const students = ['ana', 'bo']
  const problems = Array.from({ length: 18 }, (_, index) => `exr-${index + 1}`)
  feedback = await harness({ students, problems })
  const returnedByStudent = new Map(students.map(student => [student, []]))
  const room = studentOverlayRoomId(BOOK_ROOM, feedback.instructorId)
  const editor = newEditor()
  let root = createRoot(document.getElementById('react'))
  try {
    for (const problem of problems) document.body.insertAdjacentHTML('beforeend', `<div id="${problem}" class="callout-exercise">${problem}</div><div class="callout-solution"><div class="callout-header">Solution ${problem}</div></div>`)
    let navigation
    const picked = []
    installSolutionMarking(document, { answersFor: async problem => students.map(name => ({ studentId: `qtm285:${name}`, displayName: name, contentRef: name, load: async () => {
      const answer = document.createElement('div'); answer.textContent = `${name}'s answer to ${problem}`; return answer
    } })), onContext: (_id, nav) => { navigation = nav },
      onPick: (problem, answer) => picked.push(`${problem}/${answer.studentId}`), canSelectStudent: session.saveSticky })
    for (const [problemIndex, problem] of problems.entries()) {
      document.querySelectorAll('.tlda-marking-pick-button')[problemIndex].click()
      await navigation.step(1)
      for (const student of students) {
        const seed = [`Solution ${problem}`, `${student} ${problem}`].map((label, index) => ({ id: td.createShapeId(), type: 'html-snapshot', x: index * 300, y: 0,
          props: { w: 280, h: 200, cssW: 280, cssH: 200, html: `<p>${label}</p>`, label } }))
        await session.startSticky(SOLUTIONS, { record: false, seed, seedFrom: editor, inMine: true,
          marks: { assignmentId: 'hw1', studentId: `qtm285:${student}`, problemId: `ans-${problem}`, studentName: student } })
        await React.act(async () => root.render(React.createElement(RecordingOnlyStickyBar, { roomId: BOOK_ROOM, documentEditor: editor, targetEditor: editor,
          targetRoomId: room, mineEditor: editor, mineRoomId: room, targetMine: () => editor.updateInstanceState({ isReadonly: false }), readerRole: 'instructor' })))
        assert.ok(seed.every(shape => !editor.getShape(shape.id)), 'a recording-only layer cannot expose the copies before Record')
        await React.act(async () => root.unmount())
        session.endStickySession()
        await settle()
        root = createRoot(document.getElementById('react'))
        await session.startSticky(SOLUTIONS, { record: false, seed, seedFrom: editor, inMine: true,
          marks: { assignmentId: 'hw1', studentId: `qtm285:${student}`, problemId: `ans-${problem}`, studentName: student } })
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
        await React.act(async () => { saved = navigation.saveAndNext(`qtm285:${student}`, () => saveMarking({
          save: session.saveSticky, hasSavedMarking: () => editor.getCurrentPageShapes().some(shape => shape.type === 'av-sticky'),
          grade: async () => { const response = await feedback.request(`/assignments/hw1/submissions/qtm285%3A${student}/grade`, 'instructor', {}); assert.equal(response.status, 200) },
        })) })
        for (let i = 0; i < 30 && session.getStickySession().status !== 'idle'; i++) await settle()
        assert.equal(session.getStickySession().status, 'idle', session.getStickySession().error ?? '')
        await saved
        assert.deepEqual(navigation.position(), { index: 1, total: 2 }, 'advance once then stay on the final student of this problem')
        assert.equal(feedback.status(student), 'graded')
        assert.equal(mediaRequests, 0, 'saving ordinary marks never requests media')
        const take = delivered.at(-1)
        assert.equal(take.duration_ms, 0)
        assert.equal(take.audioMime, '')
        assert.equal(requests.some(url => url.endsWith('/audio')), false)
        const wrapped = editor.getCurrentPageShapes().find(shape => shape.type === 'av-sticky' && shape.props.recordingId === take.id)
        assert.ok(wrapped)
        assert.equal(wrapped.props.recordingId, take.id)
        assert.equal(wrapped.meta.marks.studentId, `qtm285:${student}`)
        const returned = await feedback.request(`/assignments/hw1/submissions/qtm285%3A${student}/return-sticky`, 'instructor', { problemId: `ans-${problem}`, bookRoomId: BOOK_ROOM, sticky: wrapped })
        const result = await returned.json()
        assert.equal(returned.status, 200, JSON.stringify(result))
        const studentTake = JSON.parse(readFileSync(join(feedback.recordings, `${result.returnedSticky.recordingId}.json`), 'utf8'))
        assert.deepEqual(studentTake.events, take.events)
        assert.equal(studentTake.duration_ms, 0)
        returnedByStudent.get(student).push({ id: studentTake.id, events: studentTake.events, problem })
        assert.ok(marks.every(shape => !editor.getShape(shape.id)), 'acknowledged wrapper replaces loose ink')
        const player = newEditor()
        try {
          const engine = new PlaybackEngine(player, studentTake.events)
          engine.enter(); engine.seek(studentTake.duration_ms)
          assert.ok([...seed, ...marks].every(shape => player.getShape(shape.id)), 'resting final state contains both callouts and all marks')
          engine.exit()
        } finally { player.dispose() }
        await React.act(async () => root.unmount())
        await settle()
        root = createRoot(document.getElementById('react'))
      }
    }
    assert.deepEqual(picked, problems.flatMap(problem => students.map(student => `${problem}/qtm285:${student}`)))
    assert.equal(delivered.length, students.length * problems.length)
    for (const student of students) {
      const response = await feedback.request('/assignments/hw1/mine/export', student)
      assert.equal(response.status, 200)
      const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
      const manifest = JSON.parse(strFromU8(files['export.json']))
      assert.deepEqual(manifest.submissions.map(row => row.studentId), [`qtm285:${student}`])
      assert.equal(manifest.submissions[0].recordings.length, problems.length, 'the complete assignment contains every returned problem')
      const sourcePath = Object.keys(files).find(file => file.endsWith('/main.md'))
      assert.ok(sourcePath)
      for (const problem of problems) assert.ok(strFromU8(files[sourcePath]).includes(`${student}'s complete synthetic answer to ${problem}`))
      for (const returned of returnedByStudent.get(student)) {
        const file = Object.keys(files).find(file => file.endsWith(`/${returned.id}.json`))
        assert.ok(file, `${student}/${returned.problem} is included in the complete returned assignment`)
        assert.deepEqual(JSON.parse(strFromU8(files[file])).events, returned.events)
      }
      const other = students.find(name => name !== student)
      for (const returned of returnedByStudent.get(other)) assert.ok(!Object.keys(files).some(file => file.endsWith(`/${returned.id}.json`)))
      assert.equal(feedback.status(student), 'returned')
    }
  } finally {
    await React.act(async () => root.unmount())
    session.endStickySession()
    editor.dispose()
    await feedback.close()

  }
})

after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    for (const timer of intervals) clearInterval(timer)
    globalThis.setInterval = originalInterval
    dom.window.close()
})

test('native solution opening reaches real foreground controls, custom ink, Wrap and Next', async () => {
  feedback = await harness({ students: ['ana', 'bo'], problems: ['exr-ui'] })
  const room = studentOverlayRoomId(BOOK_ROOM, feedback.instructorId)
  const { PenTool } = await import('../src/tools/PenTool/PenTool')
  const { RibbonHighlightTool } = await import('../src/tools/RibbonHighlightTool')
  const { BrowseTool } = await import('../src/tools/BrowseTool/BrowseTool')
  const selection = await import('../src/classroom/markingSelection')
  const solutionModule = await import('../src/classroom/solutionMarking')
  const { markingSaveAction } = await import('../src/classroom/saveMarking')
  const editor = new td.Editor({ store: td.createTLStore({ shapeUtils }), shapeUtils, bindingUtils: td.defaultBindingUtils,
    tools: [...[...td.defaultTools, ...td.defaultShapeTools].filter(tool => !['draw', 'highlight', 'select'].includes(tool.id)), PenTool, RibbonHighlightTool, BrowseTool],
    getContainer: () => document.getElementById('editor'), initialState: 'select' })
  selection.setMarkingLayerEditor(editor)
  const frame = document.createElement('iframe')
  document.body.append(frame)
  Object.defineProperty(frame, 'offsetWidth', { value: 800 })
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 })
  const chapter = frame.contentDocument
  chapter.body.innerHTML = '<div id="exr-ui" class="callout-exercise">Question</div><details class="callout-solution"><summary>Solution</summary><p>Worked solution</p></details>'
  const disclosure = chapter.querySelector('details')
  disclosure.getBoundingClientRect = () => ({ left: 0, top: 0, width: 280, height: 200 })
  const uiSource = ts.createSourceFile('MarkingSticky.tsx', readFileSync(new URL('../src/classroom/MarkingSticky.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const uiCode = uiSource.statements.filter(node => ts.isFunctionDeclaration(node) || ts.isVariableStatement(node) && node.getText(uiSource).includes('GAP_CSS')).map(node => node.getText(uiSource).replace(/^export /, '')).join('\n')
  let snapshots = 0
  // jsdom does not lay out the offscreen snapshot iframe. Only this rendering
  // boundary supplies measured synthetic copies; no session or seed is injected.
  const buildHtmlSnapshot = async ({ markup, cssW }) => { snapshots++; return { html: markup, cssW, cssH: 200, linked: [] } }
  const uiPool = { ...dependencies, ...React, React, createPortal, ...td, ...session, ...recorder, ...selection, ...solutionModule,
    buildHtmlSnapshot, markingSaveAction, saveMarking,
    classroomApi: { grade: async (_assignment, student) => {
      const response = await feedback.request(`/assignments/hw1/submissions/${encodeURIComponent(student)}/grade`, 'instructor', {})
      assert.equal(response.status, 200)
    } } }
  const names = new Set(['React', ...uiSource.statements.filter(ts.isImportDeclaration).flatMap(statement =>
    statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
      ? statement.importClause.namedBindings.elements.filter(binding => !binding.isTypeOnly).map(binding => binding.name.text) : [])])
  const uiDependencies = Object.fromEntries(Object.entries(uiPool).filter(([name]) => names.has(name)))
  const MarkingSticky = new Function(...Object.keys(uiDependencies), compile(`${uiCode}\nreturn MarkingSticky`))(...Object.values(uiDependencies))
  const hookSource = ts.createSourceFile('hook.tsx', readFileSync(new URL('../src/classroom/useSolutionChapterMarking.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const callbacks = {}
  const visit = node => {
    if (ts.isPropertyAssignment(node) && ['onContext', 'onShow'].includes(node.name.getText(hookSource))) callbacks[node.name.getText(hookSource)] = node.initializer.getText(hookSource)
    ts.forEachChild(node, visit)
  }
  visit(hookSource)
  const callback = (name, env) => new Function(...Object.keys(env), compile(`return (${callbacks[name]})`))(...Object.values(env))
  function Harness() {
    const [context, setContext] = React.useState(null)
    const [pairs, setActivePairs] = React.useState([])
    const contextRef = React.useRef(null)
    React.useEffect(() => {
      const installed = installSolutionMarking(chapter, { contextControls: true, canSelectStudent: session.saveSticky,
        canAdvance: nav => contextRef.current?.navigation === nav && session.getStickySession().status === 'idle',
        answersFor: async () => ['ana', 'bo'].map(name => ({ studentId: `qtm285:${name}`, displayName: name, contentRef: name,
          load: async () => { const answer = chapter.createElement('div'); answer.textContent = `${name}'s full answer`; return answer } })),
        onContext: callback('onContext', { ...session, contextRef, setContext, cancelled: false }),
        onShow: callback('onShow', { setActivePairs, frameDocument: chapter, assignment: { id: 'hw1' }, solutionsDocKey: SOLUTIONS }),
      })
      return installed.remove
    }, [])
    return React.createElement(React.Fragment, null,
      React.createElement(MarkingSticky, { pairs, context, editor }),
      React.createElement(StickyBar, { roomId: BOOK_ROOM, documentEditor: editor, targetEditor: editor, targetRoomId: room,
        mineEditor: editor, mineRoomId: room, targetMine: () => editor.updateInstanceState({ isReadonly: false }), readerRole: 'instructor' }))
  }
  const root = createRoot(document.getElementById('react'))
  const waitFor = async predicate => { for (let i = 0; i < 60 && !predicate(); i++) await settle(); assert.ok(predicate(), 'DOM flow reached the expected state') }
  const click = async label => {
    const button = [...document.querySelectorAll('.tlda-marking-panel button')].find(button => button.textContent === label)
    assert.ok(button, `foreground ${label} button exists`); assert.equal(button.disabled, false)
    await React.act(async () => button.click())
  }
  const mediaBefore = mediaRequests
  try {
    await React.act(async () => root.render(React.createElement(Harness)))
    assert.equal(document.querySelector('.tlda-marking-panel'), null)
    await React.act(async () => disclosure.querySelector('summary').click())
    await waitFor(() => document.querySelector('.tlda-marking-panel'))
    await click('Students')
    await waitFor(() => document.querySelector('[data-tlda-student="qtm285:ana"]'))
    await React.act(async () => document.querySelector('[data-tlda-student="qtm285:ana"]').click())
    await waitFor(() => session.getStickySession().status === 'writing')
    assert.equal(snapshots, 2, 'the actual MarkingAnswer prepared both copies')
    assert.equal(session.getStickySession().marks.studentId, 'qtm285:ana')
    for (const tool of ['draw', 'highlight']) {
      editor.setCurrentTool(tool)
      const y = tool === 'draw' ? 60 : 100
      for (const [name, x] of [['pointer_down', 340], ['pointer_move', 370], ['pointer_up', 400]]) {
        editor.dispatch({ type: 'pointer', name, target: 'canvas', point: new td.Vec(x, y, .5), pointerId: 1, button: 0, isPen: true,
          shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false })
        editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
      }
    }
    await settle()
    assert.equal(editor.getCurrentPageShapes().filter(shape => ['draw', 'highlight'].includes(shape.type)).length, 2)
    await click('Wrap / save') // Custom highlighter remains selected.
    await waitFor(() => session.getStickySession().status === 'idle')
    assert.ok(selection.hasWrappedMarking('ans-exr-ui', 'qtm285:ana'))
    editor.setCurrentTool('select') // Actual Browse tool; no navigation helper call.
    await click('Save & next')
    await waitFor(() => session.getStickySession().status === 'writing' && session.getStickySession().marks?.studentId === 'qtm285:bo')
    assert.equal(feedback.status('ana'), 'graded')
    assert.equal(snapshots, 4)
    assert.equal(mediaRequests, mediaBefore)
    assert.match(document.querySelector('.tlda-marking-panel').textContent, /bo/)
  } finally {
    await React.act(async () => root.unmount())
    session.discardSticky()
    selection.setMarkingLayerEditor(null)
    editor.dispose(); frame.remove()
    await feedback.close()
  }
})

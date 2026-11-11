import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

for (const [aliceFirst, preserveSelection] of [[true, true], [false, true], [false, false]]) test(`mounted peers: ${aliceFirst ? 'local-first' : 'remote-first'} overlap, ${preserveSelection ? 'preserved redo caret' : 'old-command counterfactual'}`, async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="a"></div><div id="b"></div><button id="outside">Outside</button>', { pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  const { EditorState } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { history, undo, redo } = await import('@codemirror/commands')
  const { yCollab } = await import('y-codemirror.next')
  const Y = await import('yjs')
  const { remoteEditsStayOutOfHistory, undoPreservingRedoSelection } = await import('../src/shapes/source-editor-history')
  const a = new Y.Doc(), b = new Y.Doc()
  // Pin both CRDT tie-break orders; random client IDs concealed the caret
  // failure on about half the runs. These are isolated, disposable documents.
  a.clientID = aliceFirst ? 1 : 2
  b.clientID = aliceFirst ? 2 : 1
  a.getText('source').insert(0, 'one\ntwo\nthree\n')
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
  const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('        const handleWriteOnBlur =')
  const end = source.indexOf("        view.dom.addEventListener('focusout'", start)
  assert.ok(start >= 0 && end > start)
  const blurHandler = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  // The editor's choice of when to send for a build (preferences 'source-save-trigger'):
  // after a typing pause (the default), on leaving the editor, or only on Cmd-S.
  function peer(doc: InstanceType<typeof Y.Doc>, id: string, trigger: 'pause' | 'leave' | 'manual' = 'pause') {
    let remote = false, flushes = 0
    const text = doc.getText('source')
    const view = new EditorView({ parent: document.getElementById(id)!, state: EditorState.create({ doc: text.toString(),
      extensions: [history(), remoteEditsStayOutOfHistory(() => remote), yCollab(text, null)] }) })
    const flushWriteRef = { current: () => { flushes++ } }
    const saveTriggerRef = { current: trigger }
    const handler = new Function('view', 'flushWriteRef', 'saveTriggerRef', `${blurHandler}; return handleWriteOnBlur`)(view, flushWriteRef, saveTriggerRef)
    view.dom.addEventListener('focusout', handler)
    return { view, text, flushes: () => flushes, receive(update: Uint8Array) { remote = true; try { Y.applyUpdate(doc, update, 'source-room') } finally { remote = false } } }
  }
  const alice = peer(a, 'a'), bob = peer(b, 'b')
  t.after(() => { alice.view.destroy(); bob.view.destroy(); a.destroy(); b.destroy(); dom.window.close() })
  // Hold transport: both users insert at the same source position before seeing
  // the other edit. This is collaborative room convergence, not Git divergence.
  alice.view.dispatch({ selection: { anchor: 4 } })
  bob.view.dispatch({ selection: { anchor: 4 } })
  alice.view.dispatch({ changes: { from: 4, insert: 'ALICE ' }, selection: { anchor: 10 }, userEvent: 'input.type' })
  bob.view.dispatch({ changes: { from: 4, insert: 'BOB ' }, selection: { anchor: 8 }, userEvent: 'input.type' })
  const aliceUpdate = Y.encodeStateAsUpdate(a), bobUpdate = Y.encodeStateAsUpdate(b)
  alice.receive(bobUpdate); bob.receive(aliceUpdate)
  assert.equal(alice.view.state.doc.toString(), bob.view.state.doc.toString())
  assert.match(alice.text.toString(), /ALICE /)
  assert.match(alice.text.toString(), /BOB /)
  assert.doesNotMatch(alice.text.toString(), /<<<<<<<|>>>>>>>/)
  const cursor = alice.view.state.selection.main.head
  assert.equal((preserveSelection ? undoPreservingRedoSelection : undo)(alice.view), true)
  assert.doesNotMatch(alice.text.toString(), /ALICE /)
  assert.match(alice.text.toString(), /BOB /)
  assert.equal(redo(alice.view), true)
  assert.equal(alice.view.state.doc.toString(), bob.view.state.doc.toString())
  alice.view.dom.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true, relatedTarget: alice.view.contentDOM }))
  assert.equal(alice.flushes(), 0)
  alice.view.dom.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true, relatedTarget: document.getElementById('outside') }))
  assert.equal(alice.flushes(), 1)
  // Leaving the editor sends after a pause and on leaving; with only Cmd-S chosen it does not.
  for (const [trigger, sends] of [['pause', 1], ['leave', 1], ['manual', 0]] as const) {
    const other = peer(new Y.Doc(), 'b', trigger)
    other.view.dom.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true, relatedTarget: document.getElementById('outside') }))
    assert.equal(other.flushes(), sends, `${trigger}: leaving the editor`)
    other.view.destroy()
  }
  if (preserveSelection) {
    assert.equal(alice.view.state.selection.main.head, cursor)
    assert.equal(alice.view.state.doc.lineAt(cursor).number, 2)
    assert.equal(alice.view.state.doc.line(1).text, 'one')
    assert.equal(alice.view.state.doc.line(3).text, 'three')
    assert.match(source, /undoPreservingRedoSelection as undo/, 'the production editor uses the corrected command')
  }
  else {
    assert.equal(cursor, 14)
    assert.equal(alice.view.state.selection.main.head, 4, 'old command loses the mapped redo caret')
  }
})

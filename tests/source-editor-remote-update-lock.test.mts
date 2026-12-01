// Two people in one deck: Dan's keystrokes reach Skip's editor as room updates
// while Skip is typing. A collaborator's update passes the `.locked` filter
// (the lock is the author's rule for their own edits, and refusing a remote
// update would split the editor from the room). Skip's own keystroke a moment
// later is his, and the lock applies to it however soon it follows.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

const dom = new JSDOM('<!doctype html><div id="skip"></div><div id="dan"></div>', { pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
})

const { EditorState } = await import('@codemirror/state')
const { EditorView } = await import('@codemirror/view')
const { yCollab } = await import('y-codemirror.next')
const Y = await import('yjs')
const { quartoLockExtension } = await import('../src/shapes/source-editor-lock')

// The production editor's room-update branch and its lock wiring, as written.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
const branchStart = source.indexOf("} else if (message?.type === 'update' && typeof message.update === 'string') {")
const branchEnd = source.indexOf("} else if (message?.type === 'status') {", branchStart)
assert.ok(branchStart >= 0 && branchEnd > branchStart, 'the room-update branch is found')
const applyUpdateBody = ts.transpileModule(
  source.slice(branchStart + "} else if (message?.type === 'update' && typeof message.update === 'string') {".length, branchEnd),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText
const remoteSync = source.match(/isRemoteSync: (\(\) => [^\n]+),\n/)?.[1]
assert.ok(remoteSync, 'the lock filter is told what a remote update is')

const deck = '# Section\n\n## Locked slide {.locked}\n\n- settled bullet\n\n## Open slide\n\n- open bullet\n'
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const base64ToUint8 = (value: string) => new Uint8Array(Buffer.from(value, 'base64'))

function editor(doc: InstanceType<typeof Y.Doc>, id: string) {
  const refs = { sourceRoomRemoteUpdateRef: { current: false }, sourceRoomApplyingRemoteRef: { current: false } }
  const scope = Object.keys(refs)
  const isRemoteSync = new Function(...scope, `return ${remoteSync}`)(...Object.values(refs))
  const notices: string[] = []
  const text = doc.getText('source')
  const view = new EditorView({
    parent: document.getElementById(id)!,
    state: EditorState.create({ doc: text.toString(), extensions: [
      quartoLockExtension({ enabled: () => true, isRemoteSync, onLockedRefusal: msg => notices.push(msg) }),
      yCollab(text, null),
    ] }),
  })
  const receive = new Function('message', 'Y', 'ydoc', 'base64ToUint8', 'requestAnimationFrame', ...scope, applyUpdateBody)
  return {
    view, notices,
    receive: (update: Uint8Array) => receive({ type: 'update', update: toBase64(update) }, Y, doc, base64ToUint8, requestAnimationFrame, ...Object.values(refs)),
  }
}

test('a keystroke into a locked slide lands, also right after a collaborator\'s update', () => {
  const skipDoc = new Y.Doc(), danDoc = new Y.Doc()
  skipDoc.getText('source').insert(0, deck)
  Y.applyUpdate(danDoc, Y.encodeStateAsUpdate(skipDoc))
  const skip = editor(skipDoc, 'skip'), dan = editor(danDoc, 'dan')
  try {
    // Dan types on the open slide; it reaches Skip's editor.
    const before = Y.encodeStateVector(danDoc)
    const open = dan.view.state.doc.toString().indexOf('- open bullet') + '- open bullet'.length
    dan.view.dispatch({ changes: { from: open, insert: ' (dan)' }, userEvent: 'input.type' })
    skip.receive(Y.encodeStateAsUpdate(danDoc, before))
    assert.match(skip.view.state.doc.toString(), /- open bullet \(dan\)/, 'the collaborator\'s edit arrives')

    // In the same frame, Skip types into the locked slide.
    const settled = skip.view.state.doc.toString().indexOf('- settled bullet') + '- settled bullet'.length
    skip.view.dispatch({ changes: { from: settled, insert: ' tampered' }, userEvent: 'input.type' })
    assert.match(skip.view.state.doc.toString(), /- settled bullet tampered/, 'Skip\'s own keystroke lands in the locked slide')
    assert.deepEqual(skip.notices, [], 'nothing was refused')

    // A collaborator's update inside the locked slide still arrives intact.
    const danBefore = Y.encodeStateVector(danDoc)
    const danSettled = danDoc.getText('source').toString().indexOf('- settled bullet') + '- settled bullet'.length
    danDoc.getText('source').insert(danSettled, ' (room)')
    skip.receive(Y.encodeStateAsUpdate(danDoc, danBefore))
    assert.equal(skip.view.state.doc.toString(), skipDoc.getText('source').toString(), 'Skip\'s editor matches the room')
    // Both concurrent insertions survive; Yjs orders them by client id.
    const settledLine = skip.view.state.doc.toString().split('\n').find(l => l.startsWith('- settled bullet')) || ''
    assert.ok(settledLine.includes('(room)') && settledLine.includes('tampered'), settledLine)
  } finally {
    skip.view.destroy(); dan.view.destroy(); skipDoc.destroy(); danDoc.destroy()
  }
})

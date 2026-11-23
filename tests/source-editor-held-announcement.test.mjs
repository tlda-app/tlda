import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// A build lands while the editor holds an unsent edit. The room says it is
// holding that text with `status: 'queued'` (announcePending), and the editor
// takes the announced text as its saved baseline. An edit that then returns to
// that text must not cancel the armed write: the room has not sent it, and the
// click-out is the only thing left that will.
//
// Executes the component's own room-status branch, document-change branch and
// focus-out handler. Browser focus delivery and the room's publication are
// measured separately against a running app.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function between(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `component text moved: ${start.trim()}`)
  return source.slice(from, to)
}
const handlers = between('  const showSourceRoomDisconnected =', '  const queueSecondaryWrite =')
  + between('        const handleWriteOnBlur =', "        view.dom.addEventListener('focusout'")
const statusBranch = between("            if (message.status === 'synced' || message.status === 'queued') {", "            } else if (message.status === 'conflict') {") + '}'
const changeBranch = between('              if (sourceRoomRemoteUpdateRef.current) {', '              queueWrite()\n') + 'queueWrite()'

function editor() {
  const timers = new Map(), sent = []
  let id = 0
  const ytext = { value: '' }
  const bindings = {
    window: { setTimeout: fn => { timers.set(++id, fn); return id }, clearTimeout: key => timers.delete(key) },
    HELD_WRITE: -1,
    saveTriggerRef: { current: 'leave' },
    WebSocket: { OPEN: 1 },
    sourceRoomSocketRef: { current: { readyState: 1, flushOwed: false, send: data => { sent.push(JSON.parse(data)); return true } } },
    sourceRoomDisconnectReasonRef: { current: '' }, sourceRoomReconnectRef: { current: '' },
    setStatus() {}, setStatusText() {}, setSourceConnectionNotice() {},
    setHeldConflictFile() {}, setServerConflictFiles() {}, normalizeFile: f => f, file: 'revision/manuscript.tex',
    loadedSourceRevisionRef: { current: null }, statusRef: { current: 'ready' }, statusTextRef: { current: '' },
    saveSeqRef: { current: 0 }, writeTimerRef: { current: null }, savedTextRef: { current: '' },
    fullSourceRef: { current: '' }, idleWriteMs: () => 4000,
    queueWriteRef: { current: null }, flushWriteRef: { current: null },
    sourceRoomRemoteUpdateRef: { current: false }, conflictFilesRef: { current: [] },
    currentHasConflictMarkers: false, trackedAnchorStatusText: () => 'L6', sourceWindowRef: { current: {} },
    ytext: { toString: () => ytext.value },
    view: { dom: { contains: () => false } },
  }
  const js = ts.transpileModule(`
    ${handlers}
    let initialBlocked = false
    function roomStatus(message) { ${statusBranch} }
    function localChange(currentText) { fullSourceRef.current = currentText; ytext.toString = () => currentText; ${changeBranch} }
    return { roomStatus, localChange, handleWriteOnBlur }
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const api = new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  return { ...api, sent, bindings, ytext }
}

const commented = 'Line 5.\n% test comment\nLine 6.\n'
const original = 'Line 5.\n\nLine 6.\n'

test('an edit returning to the text the room announced as held still sends on click-out', () => {
  const e = editor()
  e.bindings.savedTextRef.current = commented // the comment was sent and queued
  e.localChange(original) // the comment is removed: armed, not sent
  // The comment's build lands; the room still holds the removal and says so.
  e.ytext.value = original
  e.roomStatus({ type: 'status', status: 'queued', building: true, error: 'the live editor retains unpublished changes to revision/manuscript.tex against accepted head abc' })
  e.localChange('Line 5.\nx\nLine 6.\n') // a typo...
  e.localChange(original) // ...removed again
  assert.deepEqual(e.sent, [], 'nothing is sent before the click-out')
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [{ type: 'flush' }], 'clicking out sends the held removal for a build')
})

test('typing back to the saved text with nothing armed still arms nothing', () => {
  const e = editor()
  e.bindings.savedTextRef.current = original
  e.localChange(original)
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [])
})

test('a pure deletion, then click-out, sends a flush', () => {
  const e = editor()
  e.bindings.savedTextRef.current = commented
  e.localChange(original)
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [{ type: 'flush' }])
})

test('an addition, then click-out, sends a flush', () => {
  const e = editor()
  e.bindings.savedTextRef.current = original
  e.localChange(commented)
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [{ type: 'flush' }])
})

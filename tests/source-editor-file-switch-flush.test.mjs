import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// Switching the editor to another file closes the first file's source room.
// An armed write is text that room has not been sent, so leaving the file is a
// write boundary like clicking out: the flush goes to the old room before it
// closes. While text is armed, a room announcement (`queued`/`synced`) is not
// its acknowledgment, and the editor keeps the existing "Not sent" label.
//
// Executes the component's own room-status branch, document-change branch,
// focus-out handler and the source effect's cleanup.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function between(start, end, after = 0) {
  const from = source.indexOf(start, after)
  const to = source.indexOf(end, from)
  assert.ok(after >= 0 && from >= 0 && to > from, `component text moved: ${start.trim()}`)
  return source.slice(from, to)
}
const handlers = between('  const showSourceRoomDisconnected =', '  const queueSecondaryWrite =')
  + between('        const handleWriteOnBlur =', "        view.dom.addEventListener('focusout'")
const statusBranch = between("            if (message.status === 'synced' || message.status === 'queued') {", "            } else if (message.status === 'conflict') {") + '}'
const changeBranch = between('              if (sourceRoomRemoteUpdateRef.current) {', '              queueWrite()\n') + 'queueWrite()'
const cleanup = between('cancelled = true', '      roomDoc?.destroy()', source.indexOf('    loadSource()\n'))

function editor() {
  const timers = new Map(), sent = [], closed = []
  let id = 0
  const status = { status: 'ready', text: '' }
  const ytext = { value: '' }
  const roomSocket = {
    readyState: 1, flushOwed: false,
    send: data => { if (closed.length) return false; sent.push(JSON.parse(data)); return true },
    close: () => closed.push(true),
  }
  const bindings = {
    window: { setTimeout: fn => { timers.set(++id, fn); return id }, clearTimeout: key => timers.delete(key) },
    HELD_WRITE: -1,
    saveTriggerRef: { current: 'leave' },
    WebSocket: { OPEN: 1 },
    roomSocket,
    sourceRoomSocketRef: { current: roomSocket },
    sourceRoomDisconnectReasonRef: { current: '' }, sourceRoomReconnectRef: { current: '' },
    setStatus: s => { status.status = s }, setStatusText: t => { status.text = t }, setSourceConnectionNotice() {},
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
    let cancelled = false
    function roomStatus(message) { ${statusBranch} }
    function localChange(currentText) { fullSourceRef.current = currentText; ytext.toString = () => currentText; ${changeBranch} }
    function switchFile() { ${cleanup} }
    return { roomStatus, localChange, handleWriteOnBlur, switchFile }
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const api = new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  return { ...api, sent, closed, status, bindings, ytext }
}

const original = 'Line 5.\n\nLine 6.\n'
const typed = 'Line 5.\nnew text\nLine 6.\n'

test('typing into a file, then switching to another file, sends the typed text before the room closes', () => {
  const e = editor()
  e.bindings.savedTextRef.current = original
  e.localChange(typed)
  assert.deepEqual(e.sent, [], 'nothing is sent while typing')
  e.switchFile()
  assert.deepEqual(e.sent, [{ type: 'flush' }], 'the switch sends the typed text for a build')
  assert.deepEqual(e.closed, [true], 'and then closes the room')
})

test('switching files with nothing armed sends nothing', () => {
  const e = editor()
  e.bindings.savedTextRef.current = original
  e.localChange(original)
  e.switchFile()
  assert.deepEqual(e.sent, [])
  assert.deepEqual(e.closed, [true])
})

test('with the manual save trigger, a file switch sends nothing, as click-out does', () => {
  const e = editor()
  e.bindings.saveTriggerRef.current = 'manual'
  e.bindings.savedTextRef.current = original
  e.localChange(typed)
  e.switchFile()
  assert.deepEqual(e.sent, [])
})

test('a held-text announcement does not show unsent text as synced; the ack after the send does', () => {
  const e = editor()
  e.bindings.savedTextRef.current = original
  e.localChange(typed)
  assert.equal(e.status.text, 'Not sent for a build yet')
  e.ytext.value = typed
  e.roomStatus({ type: 'status', status: 'queued', building: true, error: 'the live editor retains unpublished changes to revision/manuscript.tex against accepted head abc' })
  assert.equal(e.status.text, 'Not sent for a build yet', 'the announcement is not an acknowledgment')
  assert.equal(e.status.status, 'dirty')
  e.localChange('Line 5.\nnew textx\nLine 6.\n')
  e.localChange(typed) // back to the announced text: still unsent
  assert.equal(e.status.text, 'Not sent for a build yet')
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [{ type: 'flush' }])
  e.roomStatus({ type: 'status', status: 'queued', building: true })
  assert.equal(e.status.text, 'Synced; build queued')
  assert.equal(e.status.status, 'synced')
})

test('with nothing armed, a room announcement still reads as synced', () => {
  const e = editor()
  e.roomStatus({ type: 'status', status: 'queued', building: true })
  assert.equal(e.status.text, 'Synced; build queued')
  e.roomStatus({ type: 'status', status: 'synced' })
  assert.equal(e.status.text, 'Synced')
})

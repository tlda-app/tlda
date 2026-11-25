import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// Execute the component's actual boundary handlers. This verifies dispatch and
// timer behavior, not browser focus delivery or source publication.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function between(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from)
  return source.slice(from, to)
}
const handlers = between('  const showSourceRoomDisconnected =', '  const queueSecondaryWrite =')
  + between('        const handleWriteOnBlur =', "        view.dom.addEventListener('focusout'")

function editor(connected = true, trigger = 'pause') {
  const timers = new Map(), sent = [], statuses = []
  let id = 0
  const internal = {}
  const statusRef = { current: 'ready' }
  const statusTextRef = { current: '' }
  const bindings = {
    window: { setTimeout: fn => { timers.set(++id, fn); return id }, clearTimeout: key => timers.delete(key) },
    HELD_WRITE: -1,
    saveTriggerRef: { current: trigger },
    WebSocket: { OPEN: 1 },
    sourceRoomSocketRef: { current: { readyState: connected ? 1 : 3, flushOwed: false, send: data => { if (connected) sent.push(JSON.parse(data)); return connected } } },
    sourceRoomDisconnectReasonRef: { current: 'fixture socket closed' },
    sourceRoomReconnectRef: { current: 'Next attempt at 4:01:14 PM.' },
    statusRef, statusTextRef,
    setStatus: value => { statusRef.current = value; statuses.push(value) },
    setStatusText: value => { statusTextRef.current = value; statuses.push(value) },
    setSourceConnectionNotice: value => statuses.push(value),
    saveSeqRef: { current: 0 }, writeTimerRef: { current: null },
    fullSourceRef: { current: 'typed text' }, idleWriteMs: () => 10000,
    queueWriteRef: { current: null }, flushWriteRef: { current: null },
    view: { dom: { contains: target => target === internal } },
  }
  const js = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const api = new Function(...Object.keys(bindings), `${js}; return {queueWrite, flushWrite, handleWriteOnBlur}`)(...Object.values(bindings))
  return { ...api, internal, timers, sent, statuses }
}

test('typing then leaving the editor flushes once and cancels the idle timer', () => {
  const e = editor()
  e.queueWrite()
  e.queueWrite()
  assert.equal(e.timers.size, 1)
  assert.deepEqual(e.sent, [])
  e.handleWriteOnBlur({ relatedTarget: {} })
  assert.deepEqual(e.sent, [{ type: 'flush' }])
  assert.equal(e.timers.size, 0)
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.equal(e.sent.length, 1)
})

test('focus moving within the editor leaves the pending save armed', () => {
  const e = editor()
  e.queueWrite()
  e.handleWriteOnBlur({ relatedTarget: e.internal })
  assert.deepEqual(e.sent, [])
  assert.equal(e.timers.size, 1)
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [{ type: 'flush' }])
})

test('with sending only when asked, leaving the editor sends nothing; Cmd-S does', () => {
  const e = editor(true, 'manual')
  e.queueWrite()
  assert.equal(e.timers.size, 0, 'no idle send armed')
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [])
  e.flushWrite()
  assert.deepEqual(e.sent, [{ type: 'flush' }])
})

test('disconnected focus-out reports retained edits rather than syncing', () => {
  const e = editor(false)
  e.queueWrite()
  e.handleWriteOnBlur({ relatedTarget: null })
  assert.deepEqual(e.sent, [])
  assert.equal(e.timers.size, 0)
  assert.match(e.statuses.at(-1), /Not connected.*new edits remain.*fixture socket closed/)
  assert.ok(!e.statuses.includes('syncing'))
})

test('selecting the voice target preserves Vim search focus inside the editor', () => {
  const searchInput = {}, outside = {}, content = {}
  const document = { activeElement: searchInput }
  const view = {
    state: { readOnly: false },
    dom: { contains: node => node === searchInput || node === content },
    focus: () => { document.activeElement = content },
  }
  const voiceSessionRef = { current: null }
  let accumulator
  const bindings = {
    document, voiceSessionRef, voiceUpdateRef: { current: () => {} }, voiceStopRef: { current: () => {} },
    getPref: key => key === 'source-editor-voice-target',
    setVoiceAccumulator: value => { accumulator = value },
  }
  const helper = between('  const activateVoiceEditor =', '\n  useEffect(() => {\n    const onUpdate = voiceUpdateRef.current')
  const js = ts.transpileModule(helper, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const activate = new Function(...Object.keys(bindings), `${js}; return activateVoiceEditor`)(...Object.values(bindings))
  activate(view)
  assert.equal(document.activeElement, searchInput, 'Vim must keep receiving the query keystrokes')
  assert.equal(voiceSessionRef.current.view, view, 'voice targeting still updates')
  assert.equal(accumulator.label, 'editor')
  document.activeElement = outside
  activate(view)
  assert.equal(document.activeElement, content, 'positive control: activating from outside still focuses the editor')
})

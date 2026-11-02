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

function editor(connected = true) {
  const timers = new Map(), sent = [], statuses = []
  let id = 0
  const internal = {}
  const bindings = {
    window: { setTimeout: fn => { timers.set(++id, fn); return id }, clearTimeout: key => timers.delete(key) },
    WebSocket: { OPEN: 1 },
    sourceRoomSocketRef: { current: { readyState: connected ? 1 : 3, send: data => { if (connected) sent.push(JSON.parse(data)); return connected } } },
    sourceRoomDisconnectReasonRef: { current: 'fixture socket closed' },
    setStatus: value => statuses.push(value), setStatusText: value => statuses.push(value),
    saveSeqRef: { current: 0 }, writeTimerRef: { current: null },
    fullSourceRef: { current: 'typed text' }, idleWriteMs: () => 10000,
    queueWriteRef: { current: null }, flushWriteRef: { current: null },
    view: { dom: { contains: target => target === internal } },
  }
  const js = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const api = new Function(...Object.keys(bindings), `${js}; return {queueWrite, handleWriteOnBlur}`)(...Object.values(bindings))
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

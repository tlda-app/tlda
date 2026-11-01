import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
const start = source.indexOf('  const applyConflictSide = (side: ConflictSide) => {')
const end = source.indexOf('\n  const resolveConflict =', start)
assert.ok(start >= 0 && end > start)
const handler = source.slice(start, end)
  .replace('(side: ConflictSide)', '(side)')
  .replace('catch (error: unknown)', 'catch (error)')

function heldEditor({ response, refusal } = {}) {
  const file = 'decks/power.qmd'
  const writes = [], statuses = [], dispatches = [], reads = [], resolutions = []
  const editability = new Compartment()
  const view = {
    state: EditorState.create({ doc: 'HELD LOCAL TEXT', extensions: [editability.of([])] }),
    contentDOM: { blur() {} },
    dispatch(value) { dispatches.push(value); this.state = this.state.update(value).state },
  }
  const cmViewRef = { current: view }
  const generation = { current: 1 }
  let finished
  const completed = new Promise(resolve => { finished = resolve })
  const bindings = {
    cmViewRef,
    sourceLoadGenerationRef: generation,
    incomingEditabilityRef: { current: editability },
    voiceSessionRef: { current: null },
    voiceUpdateRef: { current: null },
    writeTimerRef: { current: null },
    clearVoiceAccumulator() {},
    EditorState,
    EditorView,
    conflictRawTextRef: { current: '' },
    conflictMergeDocs: () => null,
    heldConflictFile: file,
    normalizeFile: value => value,
    file,
    choosingIncoming: false,
    resolveConflict: () => resolutions.push('ours'),
    doc: { projectName: 'power' },
    setChoosingIncoming: value => { if (!value) finished() },
    setStatus: value => statuses.push(value),
    setStatusText: value => statuses.push(value),
    resolveSourceFilePath: async value => value,
    projectApiPath: (project, path) => `/api/projects/${project}${path}`,
    fetch: async url => { reads.push(url); return response },
    writeSourceFile: async (...args) => { if (refusal) throw new Error(refusal); writes.push(args) },
  }
  const apply = new Function(...Object.keys(bindings), `${handler}; return applyConflictSide`)(...Object.values(bindings))
  return { apply, completed, writes, statuses, dispatches, reads, resolutions, file, view, cmViewRef, generation }
}

const revision = 'a'.repeat(40)
const incoming = (pin = revision) => ({ ok: true, headers: new Headers(pin ? { 'X-TLDA-Source-Revision': pin } : {}), text: async () => 'ACCEPTED INCOMING TEXT' })

for (const conflicted of [true, false]) test(`unchanged restored text ${conflicted ? 'still submits an explicit held resolution' : 'keeps the ordinary no-op'}`, async () => {
  const from = source.indexOf('  const writeSource = async (')
  const to = source.indexOf('\n  // Replace the buffer', from)
  assert.ok(from >= 0 && to > from)
  const body = source.slice(from, to)
    .replace('(nextFullText: string, seq: number)', '(nextFullText, seq)')
    .replace('catch (err: any)', 'catch (err)')
  const writes = []
  const file = 'decks/power.qmd'
  const bindings = {
    doc: { projectName: 'power' }, file,
    normalizeFile: value => value,
    savedTextRef: { current: 'RESTORED HELD TEXT' },
    conflictFiles: conflicted ? [file] : [],
    setStatus() {}, setStatusText() {},
    trackedAnchorStatusText: () => '',
    sourceWindowRef: { current: { targetLine: 1 } },
    loadedSourceRevisionRef: { current: revision },
    writeSourceFile: async (...args) => { writes.push(args); return { sourceRevision: revision } },
    saveSeqRef: { current: 1 },
    setHeldConflictFile() {},
    conflictRawTextRef: { current: '' }, fullSourceRef: { current: '' },
    setSourceHasConflictMarkers() {}, hasConflictMarkers: () => false,
    sourceWindowForText: () => ({ targetLine: 1 }),
  }
  const write = new Function(...Object.keys(bindings), `${body}; return writeSource`)(...Object.values(bindings))
  await write('RESTORED HELD TEXT', 1)
  assert.deepEqual(writes, conflicted ? [[file, 'RESTORED HELD TEXT', revision]] : [],
    'a held choice is a publication request even when the reopened buffer has not been typed into')
})

test('held theirs submits accepted bytes with their revision, without replacing the local buffer', async () => {
  const editor = heldEditor({ response: incoming() })
  editor.apply('theirs')
  assert.equal(editor.view.state.readOnly, true)
  assert.equal(editor.view.state.facet(EditorView.editable), false)
  await Promise.race([editor.completed, new Promise((_, reject) => setTimeout(() => reject(new Error('held choice did nothing')), 500))])
  assert.deepEqual(editor.reads, ['/api/projects/power/source/decks%2Fpower.qmd'])
  assert.deepEqual(editor.writes, [[editor.file, 'ACCEPTED INCOMING TEXT', revision]])
  assert.ok(editor.dispatches.every(d => !d.changes))
  assert.equal(editor.view.state.doc.toString(), 'HELD LOCAL TEXT')
  assert.equal(editor.view.state.readOnly, false)
  assert.equal(editor.view.state.facet(EditorView.editable), true)
  assert.deepEqual(editor.statuses, ['syncing', 'Choosing incoming version...'])
})

test('held theirs refuses an unversioned incoming file', async () => {
  const editor = heldEditor({ response: incoming(null) })
  editor.apply('theirs')
  await editor.completed
  assert.deepEqual(editor.writes, [])
  assert.ok(editor.dispatches.every(d => !d.changes))
  assert.match(editor.statuses.at(-1), /Incoming version not chosen.*no revision/)
})

test('a moved accepted head leaves held text and reports refusal without retrying', async () => {
  const editor = heldEditor({ response: incoming(), refusal: 'stale base: accepted head moved' })
  editor.apply('theirs')
  await editor.completed
  assert.equal(editor.reads.length, 1)
  assert.ok(editor.dispatches.every(d => !d.changes))
  assert.match(editor.statuses.at(-1), /Incoming version not chosen.*stale base/)
})

test('marker-free ours does not use the incoming recovery path', () => {
  const editor = heldEditor({ response: incoming() })
  editor.apply('ours')
  assert.deepEqual(editor.resolutions, ['ours'])
  assert.deepEqual(editor.reads, [])
  assert.deepEqual(editor.writes, [])
})

test('held text changed during the incoming read is not submitted or replaced', async () => {
  let release
  const body = new Promise(resolve => { release = resolve })
  const response = incoming()
  response.text = () => body
  const editor = heldEditor({ response })
  editor.apply('theirs')
  await new Promise(setImmediate)
  editor.view.dispatch({ changes: { from: 0, to: editor.view.state.doc.length, insert: 'NEW HELD TEXT' } })
  release('ACCEPTED INCOMING TEXT')
  await editor.completed
  assert.deepEqual(editor.writes, [])
  assert.equal(editor.view.state.doc.toString(), 'NEW HELD TEXT')
  assert.equal(editor.view.state.readOnly, false)
  assert.equal(editor.statuses.at(-2), 'dirty')
  assert.match(editor.statuses.at(-1), /held text changed.*text is retained/)
})

test('a late read for a replaced source pane changes neither source nor current status', async () => {
  let release
  const body = new Promise(resolve => { release = resolve })
  const response = incoming()
  response.text = () => body
  const editor = heldEditor({ response })
  editor.apply('theirs')
  await new Promise(setImmediate)
  editor.cmViewRef.current = null
  const before = [...editor.statuses]
  release('ACCEPTED INCOMING TEXT')
  await new Promise(setImmediate)
  assert.deepEqual(editor.writes, [])
  assert.deepEqual(editor.statuses, before)
  assert.equal(editor.dispatches.length, 1)
})

test('starting another source load invalidates the choice before the old view is destroyed', async () => {
  let release
  const body = new Promise(resolve => { release = resolve })
  const response = incoming()
  response.text = () => body
  const editor = heldEditor({ response })
  editor.apply('theirs')
  await new Promise(setImmediate)
  editor.generation.current += 1
  const before = [...editor.statuses]
  release('ACCEPTED INCOMING TEXT')
  await new Promise(setImmediate)
  assert.deepEqual(editor.writes, [])
  assert.deepEqual(editor.statuses, before)
})

// A Codex exec cell that patches a file with an inline string names the file.
//
// 2026-11-11, perf-builds-owner: `text(await tools.apply_patch("*** Begin
// Patch\n*** Update File: ...qmd ..."))` produced an Edit with no file, so the
// daemon recorded no edit and the save was stamped no-observed-edit; its build
// card had no saver.
import assert from 'node:assert/strict'
import test from 'node:test'

import { parseCodexRecord } from './codex-activity.mjs'

const file = '/Users/you/worktrees/paper/decks/deck.qmd'
const patch = `*** Begin Patch\n*** Update File: ${file}\n@@\n-# Old title\n+# New title\n*** End Patch`

const execCell = input => ({
  timestamp: '2026-11-11T02:40:52.153Z',
  type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input },
})

test('an inline patch string becomes an Edit of the file it updates', () => {
  const ev = parseCodexRecord(execCell(`text(await tools.apply_patch(${JSON.stringify(patch)}));`))
  const edit = ev.blocks.find(block => block.name === 'Edit')
  assert.equal(edit?.input?.file_path, file, JSON.stringify(ev.blocks))
})

test('a patch bound to a variable first still does', () => {
  const ev = parseCodexRecord(execCell(`const p = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(p));`))
  assert.equal(ev.blocks.find(block => block.name === 'Edit')?.input?.file_path, file)
})

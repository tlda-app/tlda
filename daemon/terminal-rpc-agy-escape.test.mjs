import test from 'node:test'
import assert from 'node:assert/strict'

import { interruptKeyForKind, terminalInputForKind } from './terminal-rpc.mjs'

// Skip, 2026-11-06: "agy uses alt-m where other harnesses use esc so we may
// need to translate our in-app esc".
test('the interrupt key is Alt+M for agy and Escape for every other harness', () => {
  assert.equal(interruptKeyForKind('agy'), 'M-m')
  for (const kind of ['claude', 'codex', 'muse', 'goose', null]) assert.equal(interruptKeyForKind(kind), 'Escape')
})

test('an Escape typed into an agy terminal reaches the pane as Alt+M', () => {
  assert.equal(terminalInputForKind('\x1b', 'agy'), '\x1bm')
})

test('other input, and Escape for other harnesses, pass through unchanged', () => {
  for (const data of ['\x1b[A', '\x1b[B', '\x1bOP', 'hello', '\r', '\x03']) assert.equal(terminalInputForKind(data, 'agy'), data)
  for (const kind of ['claude', 'codex', null]) assert.equal(terminalInputForKind('\x1b', kind), '\x1b')
})

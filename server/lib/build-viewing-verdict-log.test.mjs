import assert from 'node:assert/strict'
import test from 'node:test'

import * as dispatch from './build-dispatch.mjs'

// A build left in background while someone reads its project has two possible
// causes: no fresh viewing report names the project, or one does and the
// verdict ignored it. Each scheduling line carries the evidence that tells them
// apart. Namespace import so a revision without these fails on the assertion.

const now = 1_000_000
const entries = [
  ['tab-a', { doc: 'paper', updatedAt: now - 40_000 }],
  ['tab-b', { doc: 'paper', updatedAt: now - 3_000 }],
  ['tab-c', { doc: 'notes', updatedAt: now - 1_000 }],
]

test('the evidence counts the connections naming a project and the age of the freshest', () => {
  assert.equal(typeof dispatch.viewingEvidence, 'function')
  assert.deepEqual(dispatch.viewingEvidence(entries, 'paper', now), { connections: 3, naming: 2, freshestAgeMs: 3_000 })
  assert.deepEqual(dispatch.viewingEvidence(entries, 'thesis', now), { connections: 3, naming: 0, freshestAgeMs: null })
})

test('a demotion names what the viewing presence held', () => {
  const lines = []
  dispatch.reportViewingVerdicts({
    changes: [{ name: 'thesis', viewed: false, previous: 10, osPriority: 19, outcome: { ok: true, remote: 'pending-spawn' } }],
    evidenceFor: project => dispatch.viewingEvidence(entries, project, now),
    log: line => lines.push(line),
  })
  assert.deepEqual(lines, ['[build:thesis] demoted to background (10 → 19) — scheduling pending-spawn; none of 3 open viewing connection(s) name thesis'])
})

test('a background build whose project a connection names logs once that it was not promoted, and again when the evidence changes', () => {
  const lines = []
  let held = entries
  const report = () => dispatch.reportViewingVerdicts({
    running: [{ id: 7, name: 'paper', sourceRevision: 'r9', viewed: false, osPriority: 19 }],
    evidenceFor: project => dispatch.viewingEvidence(held, project, now),
    log: line => lines.push(line),
  })
  report()
  report()
  assert.deepEqual(lines, ['[build:paper] r9: not promoted, stays background (19); 2 of 3 open viewing connection(s) name paper, freshest reported 3.0s ago (lease 15s)'])

  held = [['tab-a', { doc: 'paper', updatedAt: now - 40_000 }]]
  report()
  assert.equal(lines.length, 2)
  assert.equal(lines[1], '[build:paper] r9: not promoted, stays background (19); 1 of 1 open viewing connection(s) name paper, freshest reported 40.0s ago (lease 15s)')
})

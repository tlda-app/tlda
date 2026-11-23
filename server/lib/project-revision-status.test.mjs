import assert from 'node:assert/strict'
import test from 'node:test'
import { projectRevisionStatus } from './project-revision-status.mjs'

const row = (build, acceptSeq = 29240) => ({ project: 'bregman', sourceRevision: '91838f48', acceptSeq, build })
// The submissions a queue holds, by id; each is for the row's own build unless it says otherwise.
const queue = states => id => (states[id] ? { project: 'bregman', revision: '91838f48', ...states[id] } : null)

test('a pending row is building only while the queue holds its submission pending or running', () => {
  for (const state of ['pending', 'running']) {
    assert.equal(projectRevisionStatus([row({ state: 'pending' })], { submission: queue({ 29240: { state } }) }).status, 'building')
  }
  assert.equal(projectRevisionStatus([row({ state: 'leased' })], { submission: queue({ 29240: { state: 'running' } }) }).status, 'building')
})

test('bregman: a row reset to pending after its submission completed reads as built, with no record rewritten', () => {
  // 31 October 2026: a re-admission reset the row to `pending`; submission
  // 29240 had completed on 8 September and nothing ran again.
  const stored = row({ state: 'pending', result: null, updatedAt: '2026-10-31T09:42:07.280Z' })
  const status = projectRevisionStatus([stored], { submission: queue({ 29240: { state: 'complete' } }) })
  assert.equal(status.status, 'success')
  assert.equal(status.build.settledInQueue, 'complete')
  assert.equal(stored.build.state, 'pending', 'the journal row itself is untouched')
})

test('a settled submission reads as the queue settled it, with its reason', () => {
  const read = settled => projectRevisionStatus([row({ state: 'pending' })], { submission: queue({ 29240: settled }) })
  assert.equal(read({ state: 'failed', reason: 'DVI file not created' }).status, 'error')
  assert.equal(read({ state: 'failed', reason: 'DVI file not created' }).build.result.error, 'DVI file not created')
  assert.equal(read({ state: 'killed', reason: 'superseded' }).status, 'superseded')
  assert.match(read({ state: 'killed', reason: 'needs-rebase' }).build.result.reason, /not an ancestor/)
  assert.equal(read({ state: 'killed', reason: 'needs-rebase' }).build.result.reasonCode, 'needs-rebase')
  assert.equal(read({ state: 'killed', reason: 'superseded' }).build.result.reasonCode, 'superseded')
  assert.equal(read({ state: 'killed', reason: 'cancelled' }).status, 'cancelled')
  assert.equal(read({ state: 'killed', reason: null }).build.result.reason, 'this build was stopped without a recorded reason')
})

test('a recorded outcome and no queue at all keep the stored phase', () => {
  const settled = queue({ 29240: { state: 'complete' } })
  assert.equal(projectRevisionStatus([row({ state: 'build_failed' })], { submission: settled }).status, 'error', 'a worker record outranks the queue')
  assert.equal(projectRevisionStatus([row({ state: 'pending' })], { submission: null }).status, 'building', 'no queue to ask')
})

test('a pending row whose submission this queue does not hold is unresolved, and says so', () => {
  const status = projectRevisionStatus([row({ state: 'pending' }, 7)], { submission: queue({ 29240: { state: 'complete' } }) })
  assert.equal(status.status, 'unresolved')
  assert.equal(status.build.result.reason, 'submission 7 is not in this queue')
})

test('a submission id the queue gave to another build is not this row\'s: unresolved, naming that build', () => {
  // Preview serves revisions promoted from testing, whose rows name testing's
  // submission ids; preview's own queue may use the same id for another build.
  const other = projectRevisionStatus([row({ state: 'pending' })], { submission: queue({ 29240: { state: 'complete', project: 'deck', revision: 'aaaa' } }) })
  assert.equal(other.status, 'unresolved')
  assert.equal(other.build.result.reason, 'submission 29240 in this queue is for deck at aaaa, not this revision')
  const sameProjectOtherRevision = queue({ 29240: { state: 'complete', revision: 'bbbb' } })
  assert.equal(projectRevisionStatus([row({ state: 'pending' })], { submission: sameProjectOtherRevision }).status, 'unresolved')
})

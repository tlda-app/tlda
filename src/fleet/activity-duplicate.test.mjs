import assert from 'node:assert/strict'
import test from 'node:test'
import { foldToolCompletions } from './activity-duplicate.mjs'

const rec = (name, id, status, extra = {}) => ({ _activity: true, from: 'fleet:scribe', _toolName: name, _toolCallId: id, _toolStatus: status, _dbId: `${id}-${status}`, ...extra })

test('interleaved start and completion records of one call fold into one row', () => {
  // The order prec-scribe's records were stored in, 22:58:45-22:59:06Z.
  const rows = foldToolCompletions([
    rec('tlda/report', 'r1', 'started'),
    rec('Skill', 's1', 'started'),
    rec('tlda/report', 'r1', 'completed', { _prettyResult: 'closed' }),
    rec('Skill', 's1', 'completed'),
  ])
  assert.deepEqual(rows.map(r => [r._toolName, r._toolStatus]), [['tlda/report', 'completed'], ['Skill', 'completed']])
  assert.equal(rows[0]._prettyResult, 'closed')
})

test("a completion that lands after the run's task-closed line joins its start, not a new group", () => {
  const closed = { _evType: 'task_done', from: 'fleet:scribe' }
  const rows = foldToolCompletions([rec('tlda/report', 'r2', 'started'), closed, rec('tlda/report', 'r2', 'completed')])
  assert.deepEqual(rows.map(r => r._evType || r._toolStatus), ['completed', 'task_done'])
})

test('two calls with different ids stay two rows, and the input is not mutated', () => {
  const first = rec('Bash', 'b1', 'started')
  const rows = foldToolCompletions([first, rec('Bash', 'b2', 'started'), rec('Bash', 'b1', 'completed')])
  assert.equal(rows.length, 2)
  assert.equal(first._toolStatus, 'started')
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { dispatchSyncWarning } from '../server/lib/test-support/dispatch-sync-warning.mjs'

async function dispatch(msg) {
  const notices = []
  const events = []
  await dispatchSyncWarning({ type: 'daemon-warning', ...msg }, {
    publish: (notice, onReport) => { notices.push(notice); onReport?.() },
  }, (...event) => events.push(event))
  return { notices, events }
}

test('a document exclusion names the project and file without claiming sync failure', async () => {
  const { notices, events } = await dispatch({ project: 'paper', warning: 'document-not-in-revision', message: 'AGENTS.md is outside the document closure' })
  assert.equal(notices.length, 1)
  assert.match(notices[0].baseText, /\*\*paper\*\*.*document revision excludes files/)
  assert.match(notices[0].baseText, /AGENTS\.md/)
  assert.doesNotMatch(notices[0].baseText, /sync error|save.*admitted|save.*failed/i)
  assert.equal(notices[0].severity, 'warning')
  assert.equal(notices[0].metadataType, 'daemon_warning')
  assert.equal(events.length, 0)
})

test('an actual critical refusal retains its sync failure notice and build card', async () => {
  const { notices, events } = await dispatch({ project: 'paper', warning: 'sync-refused:not-on-work-branch', severity: 'critical', actor: 'fleet:writer', message: 'checkout is on another branch' })
  assert.equal(notices[0].baseText, '⚠️ daemon sync error on **paper**: checkout is on another branch')
  assert.equal(notices[0].actor, 'fleet:writer')
  assert.equal(notices[0].severity, 'critical')
  assert.equal(events.length, 2)
  assert.equal(events[0][0], 'sync-changed')
  assert.equal(events[1][0], 'build-card')
  assert.equal(events[1][1].syncRefused, true)
  assert.equal(events[1][1].buildFailed, 'nothing was built, because the save did not reach the project: checkout is on another branch')
})

test('other project and machine warnings retain their existing notice behavior', async () => {
  for (const project of ['paper', undefined]) {
    const { notices, events } = await dispatch({ project, warning: 'another-warning', message: 'observed condition' })
    assert.equal(notices[0].baseText, project ? '⚠️ daemon sync error on **paper**: observed condition' : '⚠️ daemon warning: observed condition')
    assert.equal(events.length, 0)
  }
})

test('a branch refusal is published as a standing condition keyed by its text and saver; other warnings are not', async () => {
  const { notices } = await dispatch({ project: 'paper', warning: 'sync-refused:not-on-work-branch', severity: 'critical', actor: 'fleet:writer', message: 'checkout is on main' })
  assert.equal(notices[0].standing, '⚠️ daemon sync error on **paper**: checkout is on main\nfleet:writer')
  for (const warning of ['sync-refused:WrongHead', 'document-not-in-revision', 'another-warning']) {
    const other = await dispatch({ project: 'paper', warning, severity: 'critical', message: 'observed condition' })
    assert.equal(other.notices[0].standing, null, warning)
  }
})

test('daemon-sync-ok clears the standing condition it told', async () => {
  const cleared = []
  await dispatchSyncWarning({ type: 'daemon-sync-ok', project: 'paper' },
    { slots: new Map(), clearStanding: async project => cleared.push(project) }, () => {})
  assert.deepEqual(cleared, ['paper'])
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { syncRefusalIsCritical } from './git-sync-manager.mjs'

test('a settle that threw raises the sync-error badge like the other refusals that lose a save', () => {
  for (const status of ['failed', 'not-on-work-branch', 'WrongHead', 'conflicted', 'unrelated-histories']) {
    assert.equal(syncRefusalIsCritical(status), true, status)
  }
  assert.equal(syncRefusalIsCritical('unknown'), false)
})

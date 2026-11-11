import assert from 'node:assert/strict'
import test from 'node:test'
import { projectSyncHealth } from './source-sync-state.mjs'

const binding = { daemonKey: 'mini:testing' }
const read = state => ({ bindings: [binding], connected: () => true, askDaemon: async () => ({ state: 'read', ...state }), reached: async () => true })

test('a checkout on its work branch with everything proposed and received is published', async () => {
  assert.deepEqual(await projectSyncHealth('paper', read({ onWorkBranch: true, unproposed: false, lastProposal: 'abc' })), { ok: true, sync: 'published' })
  assert.deepEqual(await projectSyncHealth('paper', { bindings: [] }), { ok: true, sync: 'published' }, 'no checkout binds it: nothing to say')
})

test('each of the three facts makes it not published, with the reason', async () => {
  const off = await projectSyncHealth('paper', read({ onWorkBranch: false, reason: 'paper is not syncing because this checkout is on refs/heads/x' }))
  assert.equal(off.ok, false)
  assert.match(off.error, /refs\/heads\/x/)
  const unproposed = await projectSyncHealth('paper', read({ onWorkBranch: true, unproposed: true, lastProposal: 'abc' }))
  assert.equal(unproposed.ok, false)
  assert.match(unproposed.error, /holds changes no save has sent/)
  const refused = await projectSyncHealth('paper', { ...read({ onWorkBranch: true, unproposed: false, lastProposal: 'abcdef1234567890' }), reached: async () => false })
  assert.equal(refused.ok, false)
  assert.match(refused.error, /did not accept the checkout's last save \(abcdef123456\)/)
})

test('a daemon that is not connected, cannot answer, or is saving is never a red mark', async () => {
  // nsw-precision-nov05, 2026-11-11: the daemon was stopped mid-save by a
  // deploy; a reader in that window must not see a refusal.
  const offline = await projectSyncHealth('paper', { bindings: [binding], connected: () => false })
  assert.equal(offline.ok, true)
  assert.equal(offline.sync, 'unknown')
  assert.match(offline.reason, /mini:testing\) is not connected/)
  const old = await projectSyncHealth('paper', { bindings: [binding], connected: () => true, askDaemon: async () => { throw new Error('unsupported operation sync-state') } })
  assert.equal(old.ok, true, 'a daemon without the operation reads as unknown')
  assert.match(old.reason, /unsupported operation sync-state/)
  assert.deepEqual(await projectSyncHealth('paper', { ...read({}), askDaemon: async () => ({ state: 'saving' }) }), { ok: true, sync: 'published' })
})

test('a publication the server could not restore is reported while its transaction is kept', async () => {
  const kept = await projectSyncHealth('paper', { ...read({ onWorkBranch: true, unproposed: false }), keptPublications: () => ['.build-publish-1'] })
  assert.equal(kept.ok, false)
  assert.match(kept.error, /\.build-publish-1 could not be restored/)
})

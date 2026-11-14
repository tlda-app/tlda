// A kill during startup settles the mint's waiters with the kill, and a
// refused login for a killed identity stops its process instead of offering
// reanimation. 2026-11-14: a kill 30s after an agy mint left the process
// running; its login was refused with "restore it with reanimate", and a second
// killed mint reported "mint failed, wake-settle-timeout" to its killer.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MailboxLibrarian } from '../../shared/mailbox-librarian.ts'
import { SpawnLibrarian } from '../../shared/spawn-librarian.ts'
import { cancelStartupWaiters, isRetiredDuringLaunch } from './kill-during-startup.mjs'
import { announceDeadIdentityLogin, deadIdentityRefusal } from './dead-identity-login.mjs'

test('a kill settles the pending mint mailbox and login waiter, so a later daemon failure finds nothing to deliver', async () => {
  const mailboxLibrarian = new MailboxLibrarian()
  const deadlines = []
  const spawnLibrarian = new SpawnLibrarian({ loginDeadlineMs: 60_000 })
  const mailbox = mailboxLibrarian.start({ kind: 'spawn', ownerId: 'fleet:pm', timeoutMs: 0, meta: { agentId: 'fleet:killed', name: 'killed' } })
  const other = mailboxLibrarian.start({ kind: 'spawn', ownerId: 'fleet:pm', timeoutMs: 0, meta: { agentId: 'fleet:other' } })
  const readiness = spawnLibrarian.awaitLogin({ id: 'fleet:killed', name: 'killed', onDeadline: () => deadlines.push('no-answer') })
  const records = []

  const cancelled = cancelStartupWaiters({
    mailboxLibrarian,
    spawnLibrarian,
    record: (entry, status, detail) => records.push([entry.id, status, detail.reason]),
  }, 'fleet:killed', { requestedBy: 'fleet:pm' })

  assert.deepEqual(cancelled, [mailbox.id])
  assert.deepEqual(records, [[mailbox.id, 'failed', 'killed']])
  assert.equal(mailboxLibrarian.get(mailbox.id).error, 'killed during startup by fleet:pm')
  assert.deepEqual(await readiness, { ok: false, reason: 'killed' })
  // The daemon's verdict arrives afterwards: the once-only settle refuses it,
  // which is what keeps "mint failed" from reaching the killer.
  assert.equal(mailboxLibrarian.fail(mailbox.id, 'wake-settle-timeout'), null)
  assert.equal(mailboxLibrarian.get(other.id).status, 'pending', 'another agent\'s mint is untouched')
  assert.deepEqual(deadlines, [], 'no "has not logged in yet" notice after the kill')
})

test('the daemon\'s retired-during-launch failure is recognised as the kill', () => {
  assert.equal(isRetiredDuringLaunch({ reason: 'retired-during-launch' }), true)
  assert.equal(isRetiredDuringLaunch({ error: 'mint m1 was retired (killed) during startup; its session fleet-x was stopped' }), true)
  assert.equal(isRetiredDuringLaunch({ reason: 'launch-failed', error: 'agy kickoff not delivered: wake-settle-timeout' }), false)
})

function deadAgent(metadata = {}) {
  return { id: 'fleet:e81d9237', friendly_name: 'search-reader-nov13', dead: true, metadata: { spawn_daemon_key: 'mini:testing', retiredNoticeOwner: { id: 'fleet:pm' }, ...metadata } }
}

function storeFor(agent) {
  const meta = []
  return {
    meta,
    getAgentDaemonRoute: async () => null,
    getActiveTasksByAgent: async () => [],
    updateAgentMeta: async (id, patch) => { meta.push([id, patch]); Object.assign(agent.metadata, patch) },
  }
}

test('a refused login for a killed identity stops its process and says so, without suggesting reanimate', async () => {
  const agent = deadAgent()
  const store = storeFor(agent)
  const chats = []
  const stops = []
  const result = await announceDeadIdentityLogin({
    store,
    chat: async (from, to, text) => chats.push({ from, to, text }),
    event: async () => {},
    stop: async args => { stops.push(args); return { ok: true, killed_sessions: ['fleet-search-reader-nov13-0ca0d934'] } },
  }, agent, { daemonKey: 'mini:testing', tmuxSession: 'fleet-search-reader-nov13-0ca0d934' })

  assert.equal(result.announced, true)
  assert.deepEqual(stops, [{ daemonKey: 'mini:testing', agentId: 'fleet:e81d9237', tmuxSession: 'fleet-search-reader-nov13-0ca0d934' }])
  assert.equal(chats.length, 1)
  assert.equal(chats[0].to, 'fleet:pm')
  assert.match(chats[0].text, /was killed, but its process was still running/)
  assert.match(chats[0].text, /killed `fleet-search-reader-nov13-0ca0d934`/)
  assert.doesNotMatch(chats[0].text, /reanimate/)
  assert.doesNotMatch(deadIdentityRefusal(agent), /reanimate/)
})

test('a stop that fails is reported with what the daemon said', async () => {
  const agent = deadAgent()
  const chats = []
  await announceDeadIdentityLogin({
    store: storeFor(agent),
    chat: async (from, to, text) => chats.push(text),
    event: async () => {},
    stop: async () => ({ ok: false, still_running: ['fleet-x'], error: 'tmux session fleet-x still listed after kill-session' }),
  }, agent, { tmuxSession: 'fleet-x' })
  assert.match(chats[0], /Stopping it did not finish: tmux session fleet-x still listed after kill-session/)
})

test('a second refused login stops again but does not announce again', async () => {
  const agent = deadAgent()
  const store = storeFor(agent)
  const chats = []
  let stops = 0
  const deps = { store, chat: async (...args) => chats.push(args), event: async () => {}, stop: async () => { stops += 1; return { ok: true } } }
  await announceDeadIdentityLogin(deps, agent, { tmuxSession: 'fleet-x' })
  const second = await announceDeadIdentityLogin(deps, agent, { tmuxSession: 'fleet-x' })
  assert.equal(second.duplicate, true)
  assert.equal(stops, 2)
  assert.equal(chats.length, 1)
})

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { createProjectWorkingAgents } from './project-working-agents.mjs'
import { createMachineRpc } from './machine-rpc.mjs'

test('receiver uses real indexed owner bindings and accounts for every requested candidate', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'working-agents-'))
  const ledger = new PermissionLedger(path.join(dir, 'ledger.db'))
  t.after(async () => { await ledger.close(); rmSync(dir, { recursive: true, force: true }) })
  const insert = ledger.db.prepare(`INSERT INTO permission_grants
    (id, permission_grant, updated_at, source, tmux_session, daemon_key, cwd, dead)
    VALUES (?, '{', '2026-01-01', 'test', ?, ?, ?, ?)`)
  const add = (id, cwd, daemon = 'machine:testing', session = 'session', dead = 0) =>
    insert.run(id, session, daemon, cwd, dead)
  add('fleet:match', '/work/_projects/paper')
  add('fleet:nested', '/work/paper/figures')
  add('fleet:other', '/work/paper-other')
  add('fleet:foreign', '/work/paper', 'other:testing')
  add('fleet:missing-cwd', null)
  add('fleet:dead', '/work/paper', 'machine:testing', 'session', 1)
  add('fleet:cleared', '/work/paper', 'machine:testing', null)
  add('fleet:empty-session', '/work/paper', 'machine:testing', '')
  // A bad grant must not affect this directory-only question. No full scan.
  ledger.listProcessBindings = ledger.listProcessBindingSummaries = () => assert.fail('full scan')
  ledger.parseRow = () => assert.fail('grant decoded')
  const read = ledger.getProcessBindingSummary.bind(ledger)
  const reads = []
  ledger.getProcessBindingSummary = (...args) => { reads.push(args); return read(...args) }
  const lookup = createProjectWorkingAgents({ permissionLedger: ledger, daemonKey: 'machine:testing' })
  const ids = ['match', 'nested', 'other', 'foreign', 'missing-cwd', 'dead', 'cleared', 'empty-session', 'absent'].map(id => `fleet:${id}`)
  const result = lookup({ project: 'paper', agent_ids: [...ids, ids[0]] })
  assert.deepEqual(result.outcomes.map(row => row.outcome), ['match', 'match', 'nonmatch', ...Array(6).fill('unresolved')])
  assert.deepEqual(result.outcomes.map(row => row.agentId), ids)
  assert.deepEqual(reads, ids.map(id => [id, 'machine:testing']))
  assert.equal(result.outcomes[4].reason, 'directory-unavailable')
  assert.ok(result.outcomes.every(row => Object.keys(row).every(key => ['agentId', 'outcome', 'reason'].includes(key))))
  assert.doesNotMatch(JSON.stringify(result), /\/work|permissionGrant/)
  const plan = ledger.db.prepare(`EXPLAIN QUERY PLAN ${ledger._getProcessBinding.source}`).all(ids[0], 'machine:testing')
  assert.ok(plan.some(row => /SEARCH.*USING INDEX/.test(row.detail)))
  assert.deepEqual(lookup({ project: 'paper', agent_ids: [] }), { outcomes: [] })
})

test('one binding read failure preserves other outcomes and does not expose the error payload', () => {
  const lookup = createProjectWorkingAgents({ daemonKey: 'machine:testing', log: { warn() {} }, permissionLedger: {
    getProcessBindingSummary(id, daemonKey) {
      if (id === 'fleet:bad') throw new Error('private directory and grant')
      return { id, daemonKey, tmuxSession: 'session', cwd: '/work/paper' }
    },
  } })
  assert.deepEqual(lookup({ project: 'paper', agent_ids: ['fleet:bad', 'fleet:good'] }), { outcomes: [
    { agentId: 'fleet:bad', outcome: 'unresolved', reason: 'binding-read-failed' },
    { agentId: 'fleet:good', outcome: 'match' },
  ] })
  for (const params of [{}, { project: 'paper', agent_ids: [null] }, { project: 'a/b', agent_ids: [] }]) {
    assert.throws(() => lookup(params), /requires a project and agent IDs/)
  }
})

test('actual machine RPC wraps the receiver result and the daemon registers that receiver', async () => {
  const source = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  assert.match(source, /'project-working-agents': createProjectWorkingAgents\(\{ permissionLedger, daemonKey: `\$\{MACHINE_ID\}:\$\{ACTIVE_ENV\}`, log \}\)/)
  const replies = []
  const rpc = createMachineRpc({ sendMsg: msg => replies.push(msg) })
  rpc.register({ 'project-working-agents': createProjectWorkingAgents({
    daemonKey: 'machine:testing', permissionLedger: { getProcessBindingSummary: () => null },
  }) })
  await rpc.handleRpc({ id: 'one', op: 'project-working-agents', project: 'paper', agent_ids: ['fleet:missing'] })
  assert.deepEqual(replies[0].result, { outcomes: [{ agentId: 'fleet:missing', outcome: 'unresolved', reason: 'binding-unavailable' }] })
})

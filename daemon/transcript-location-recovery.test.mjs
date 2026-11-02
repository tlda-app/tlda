import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { resolveClaudeSessionBase } from '../agent-launch/resume.mjs'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'
import { projectJsonlAgentsFromProcessBindings } from './jsonl-local-bindings.mjs'

const sid = '11111111-2222-4333-8444-555555555555'
const owner = 'fleet:location'

function setup(t, { live = true, allowed = true, originalExists = false, resolverFails = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-transcript-location-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const oldBase = path.join(home, '.tlda', 'configs', 'app')
  const teamBase = path.join(home, '.tlda', 'configs-team', 'app')
  const oldPath = path.join(oldBase, 'claude', 'projects', '-workspace', `${sid}.jsonl`)
  const newPath = path.join(teamBase, 'claude', 'projects', '-workspace', `${sid}.jsonl`)
  fs.mkdirSync(path.dirname(newPath), { recursive: true })
  fs.mkdirSync(path.dirname(oldPath), { recursive: true })
  fs.writeFileSync(newPath, '{}\n')
  if (originalExists) fs.writeFileSync(oldPath, '{}\n')
  const ledger = createPermissionLedger(path.join(home, 'ledger.sqlite'))
  t.after(() => ledger.close())
  ledger.setSync(owner, { permissionGrant: 'cwd', source: 'test' })
  ledger.setSessionSync(owner, { sessionId: sid, sessionKind: 'claude', sessionPath: oldPath,
    tmuxSession: 'fleet-location', cwd: '/example/work', daemonKey: 'mini:test' })
  const sent = [], warnings = []
  const child = new EventEmitter()
  child.send = message => sent.push(message)
  child.kill = () => {}
  const configDir = path.join(home, 'config')
  fs.mkdirSync(configDir)
  fs.writeFileSync(path.join(configDir, 'cursors.json'), JSON.stringify({ [sid]: {
    inode: fs.statSync(newPath).ino, offset: 3,
    owner: { state: 'mine', daemon_key: 'mini:test', fleet_id: owner },
  } }))
  const ingestor = createJsonlIngestor({
    configDir, cursorsFile: path.join(configDir, 'cursors.json'),
    projectsDir: path.join(oldBase, 'claude', 'projects'), daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: { info() {}, error(message) { warnings.push(message) }, warn(message) { warnings.push(message) } },
    sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => true, isServerReady: () => true,
    getAgents: () => projectJsonlAgentsFromProcessBindings(ledger.listProcessBindings(), { daemonKey: 'mini:test' }),
    listSessions: async () => ({ sessions: live ? ['fleet-location'] : [] }),
    selectAgentKind: async () => 'claude',
    harnessAdapters: { claude: { activity: { kind: 'claude', backfillSearch: false } } },
    jsonlTranscriptRoots: allowed ? [oldBase, teamBase] : [oldBase],
    resolveSessionBase: (id, options) => {
      if (resolverFails) throw new Error('session lookup unavailable')
      return resolveClaudeSessionBase(id, {
        ...options, defaultBase: path.join(home, '.claude', 'projects'), laneSweepHome: home,
      })
    },
    permissionLedger: ledger, bufferActivity() {}, extractActivityEvents: () => [],
    daemonKey: 'mini:test', forkProcess: () => child,
    watchTree: () => ({ close() {} }),
  })
  t.after(() => ingestor.shutdown())
  return { ledger, ingestor, oldPath, newPath, sent, warnings, child }
}

test('periodic desired-tail reconciliation recovers the same session in its account center', async t => {
  const h = setup(t)
  const before = h.ledger.get(owner)
  await h.ingestor.reconcileDesiredTails()
  const watch = h.sent.find(message => message.type === 'watch')
  assert.equal(watch?.jsonlPath, h.newPath)
  assert.equal(watch?.agentId, owner)
  assert.equal(watch?.sessionId, sid)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, false)
  const after = h.ledger.get(owner)
  for (const key of ['id', 'sessionId', 'sessionKind', 'tmuxSession', 'permissionGrant', 'daemonKey', 'cwd']) {
    assert.deepEqual(after[key], before[key], key)
  }
  assert.equal(after.sessionPath, h.newPath)
  assert.deepEqual(h.warnings, [])
  await h.ingestor.reconcileDesiredTails()
  assert.equal(h.sent.filter(message => message.type === 'watch').length, 1)
})

for (const [name, options] of [
  ['a non-running process', { live: false }],
  ['a destination outside allowed transcript roots', { allowed: false }],
]) test(`recovery refuses ${name}`, async t => {
  const h = setup(t, options)
  await h.ingestor.reconcileDesiredTails()
  assert.equal(h.sent.some(message => message.type === 'watch'), false)
  assert.equal(h.ledger.get(owner).sessionPath, h.oldPath)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, true)
})

test('an existing recorded file wins over another center', async t => {
  const h = setup(t, { originalExists: true })
  await h.ingestor.reconcileDesiredTails()
  assert.equal(h.ledger.get(owner).sessionPath, h.oldPath)
  assert.equal(h.sent.find(message => message.type === 'watch')?.jsonlPath, h.oldPath)
  assert.throws(() => h.ledger.setSessionSync(owner, { sessionId: sid, sessionKind: 'claude', sessionPath: h.newPath }), /identity conflict/)
})

test('relocation never permits a different session or harness', t => {
  const h = setup(t)
  for (const input of [
    { sessionId: 'aaaaaaaa-2222-4333-8444-555555555555', sessionKind: 'claude' },
    { sessionId: sid, sessionKind: 'codex' },
  ]) assert.throws(() => h.ledger.setSessionSync(owner, { ...input, sessionPath: h.newPath }), /identity conflict/)
  assert.equal(h.ledger.get(owner).sessionPath, h.oldPath)
})

test('a recovered watcher still holds while unread bytes remain', async t => {
  const h = setup(t)
  fs.appendFileSync(h.newPath, '{}\n')
  await h.ingestor.reconcileDesiredTails()
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, true)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).reason, 'transcript-not-caught-up')
})

test('cold completion is pinned to a flushed EOF and invalidated by newer bytes', async t => {
  const h = setup(t)
  await h.ingestor.reconcileDesiredTails()
  const watch = h.sent.find(message => message.type === 'watch')
  assert.equal(watch.primeStatus, true)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).completedTurnNow, false)
  h.child.emit('message', { type: 'flush', watchId: watch.watchId, offset: 3, completedTurnNow: true })
  assert.equal(h.ingestor.inspectIdleEvidence(owner).completedTurnNow, true)
  fs.appendFileSync(h.newPath, '{}\n')
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, true)
  h.child.emit('message', { type: 'flush', watchId: watch.watchId, offset: 6, completedTurnNow: false })
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, false)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).completedTurnNow, false)
})

test('one failed recovery leaves its binding held and other live tails attach', async t => {
  const h = setup(t, { resolverFails: true })
  const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const otherPath = path.join(path.dirname(h.oldPath), `${otherId}.jsonl`)
  fs.writeFileSync(otherPath, '{}\n')
  h.ledger.setSync('fleet:other', { permissionGrant: 'cwd', source: 'test' })
  h.ledger.setSessionSync('fleet:other', { sessionId: otherId, sessionKind: 'claude', sessionPath: otherPath,
    tmuxSession: 'fleet-location', cwd: '/example/other', daemonKey: 'mini:test' })
  await h.ingestor.reconcileDesiredTails()
  assert.equal(h.ledger.get(owner).sessionPath, h.oldPath)
  assert.equal(h.ingestor.inspectIdleEvidence(owner).held, true)
  assert.equal(h.sent.find(message => message.type === 'watch')?.jsonlPath, otherPath)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /bound transcript recovery failed: agent=fleet:location.*session lookup unavailable/)
})

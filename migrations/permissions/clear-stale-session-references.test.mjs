import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'

import {
  apply, assertAfterImage, assertJobsRunning, assertPreImage, assertSameProcesses, observe, open, readImage, restore,
} from './clear-stale-session-references.mjs'

// Two stale identities name a bot's session in both stores; the bot is the
// identity actually running there. Each test is one of the review's
// counterexamples (task fleet:b0df-mwcg0hy2) or the case it must not break.

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-stale-sessions-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const ledgerPath = path.join(dir, 'ledger.db')
  const mintPath = path.join(dir, 'mints.sqlite')
  const ledger = new Database(ledgerPath)
  ledger.exec(`CREATE TABLE permission_grants (id TEXT PRIMARY KEY, permission_grant TEXT, tmux_session TEXT,
    session_id TEXT, daemon_key TEXT, last_seen TEXT, dead INTEGER NOT NULL DEFAULT 0)`)
  const mints = new Database(mintPath)
  mints.exec('CREATE TABLE daemon_mints (mint_id TEXT PRIMARY KEY, fleet_id TEXT, process_state TEXT, updated_at TEXT)')
  const rows = [
    ['fleet:stale-a', 'mint-a', 'example-bot', 'example:testing'],
    ['fleet:stale-b', 'mint-b', 'example-bot', 'example:stable'],
    ['fleet:bot', 'bot:testing:example', 'example-bot', 'example:testing'],
  ]
  for (const [id, mint, session, key] of rows) {
    ledger.prepare("INSERT INTO permission_grants VALUES (?, '\"cwd\"', ?, ?, ?, '2026-08-01T00:00:00.000Z', 0)").run(id, session, `conv-${id}`, key)
    mints.prepare("INSERT INTO daemon_mints VALUES (?, ?, ?, '2026-08-01T00:00:00.000Z')")
      .run(mint, id, JSON.stringify({ mint_id: mint, tmux_session: session, daemon_key: key, harness: 'bot' }))
  }
  ledger.close(); mints.close()
  const input = {
    ledgerPath, mintPath, sessions: ['example-bot'],
    stale: [
      { fleetId: 'fleet:stale-a', mintId: 'mint-a', session: 'example-bot', daemonKey: 'example:testing' },
      { fleetId: 'fleet:stale-b', mintId: 'mint-b', session: 'example-bot', daemonKey: 'example:stable' },
    ],
    bots: [{ fleetId: 'fleet:bot', mintId: 'bot:testing:example', session: 'example-bot', daemonKey: 'example:testing' }],
  }
  const inputFile = path.join(dir, 'input.json')
  fs.writeFileSync(inputFile, JSON.stringify(input))
  const write = (file, sql, ...args) => { const db = new Database(file); db.prepare(sql).run(...args); db.close() }
  const read = () => {
    const l = new Database(ledgerPath, { readonly: true }), m = new Database(mintPath, { readonly: true })
    try { return { ledger: l.prepare('SELECT * FROM permission_grants ORDER BY id').all(), mints: m.prepare('SELECT * FROM daemon_mints ORDER BY mint_id').all() } } finally { l.close(); m.close() }
  }
  const pre = () => { const l = open(ledgerPath, true), m = open(mintPath, true); try { assertPreImage(l, m, input) } finally { l.close(); m.close() } }
  return { dir, input, inputFile, ledgerPath, mintPath, write, read, pre, image: path.join(dir, 'image.json') }
}

test('the precondition refuses a mint session or daemon key that differs from the input, for stale rows and the bot', t => {
  const s = scratch(t)
  s.pre()
  s.write(s.mintPath, "UPDATE daemon_mints SET process_state = json_set(process_state, '$.tmux_session', 'other-bot') WHERE mint_id = 'mint-a'")
  assert.throws(s.pre, /mint-a mint session other-bot, expected example-bot|names the sessions/)
  s.write(s.mintPath, "UPDATE daemon_mints SET process_state = json_set(process_state, '$.tmux_session', 'example-bot', '$.daemon_key', 'wrong:testing') WHERE mint_id = 'mint-a'")
  assert.throws(s.pre, /mint-a mint daemon key wrong:testing, expected example:testing/)
  s.write(s.mintPath, "UPDATE daemon_mints SET process_state = json_set(process_state, '$.daemon_key', 'example:testing') WHERE mint_id = 'mint-a'")
  s.write(s.ledgerPath, "UPDATE permission_grants SET daemon_key = 'wrong:testing' WHERE id = 'fleet:bot'")
  assert.throws(s.pre, /fleet:bot ledger daemon key wrong:testing, expected example:testing/)
})

test('apply and restore round-trip every column of every row', t => {
  const s = scratch(t)
  const before = s.read()
  assert.deepEqual(apply(s.input, s.inputFile, s.image), { ledger: 2, mints: 2 })
  const l = open(s.ledgerPath, true), m = open(s.mintPath, true)
  assertAfterImage(l, m, readImage(s.image, s.input), s.input); l.close(); m.close()
  assert.deepEqual(restore(s.input, s.image), { ledger: 2, mints: 2 })
  assert.deepEqual(s.read(), before)
})

test('restore refuses a stale row whose binding changed in any column, and changes nothing', t => {
  const s = scratch(t)
  apply(s.input, s.inputFile, s.image)
  s.write(s.ledgerPath, "UPDATE permission_grants SET session_id = 'conv-new' WHERE id = 'fleet:stale-a'")
  const changed = s.read()
  assert.throws(() => restore(s.input, s.image), /fleet:stale-a ledger row is neither its before- nor its after-image/)
  assert.deepEqual(s.read(), changed)
})

test('a failed second commit is reported as partial, and a repeated restore completes from the mixed state', t => {
  const s = scratch(t)
  const before = s.read()
  const failMintCommitOnce = () => {
    let failed = false
    return (file, readonly) => {
      const db = open(file, readonly)
      if (file !== s.mintPath) return db
      const prepare = db.prepare.bind(db)
      db.prepare = sql => (sql === 'COMMIT' && !failed ? (failed = true, { run() { throw new Error('disk I/O error') } }) : prepare(sql))
      return db
    }
  }
  assert.throws(() => apply(s.input, s.inputFile, s.image, { openDb: failMintCommitOnce() }),
    /apply: PARTIAL - the ledger committed and the mint store did not/)
  const mixed = s.read()
  assert.equal(mixed.ledger.find(r => r.id === 'fleet:stale-a').tmux_session, null)
  assert.deepEqual(mixed.mints, before.mints)
  assert.throws(() => restore(s.input, s.image, { openDb: failMintCommitOnce() }), /restore: PARTIAL - the ledger committed/)
  assert.deepEqual(restore(s.input, s.image), { ledger: 0, mints: 0 })
  assert.deepEqual(s.read(), before)
})

test('the after-check refuses a stale mint record that is not exactly its after-image', t => {
  const s = scratch(t)
  apply(s.input, s.inputFile, s.image)
  s.write(s.mintPath, "UPDATE daemon_mints SET process_state = json_set(process_state, '$.tmux_session', 'example-bot-elsewhere') WHERE mint_id = 'mint-b'")
  const l = open(s.ledgerPath, true), m = open(s.mintPath, true)
  try {
    assert.throws(() => assertAfterImage(l, m, readImage(s.image, s.input), s.input), /mint-b mint record is not the after-image/)
  } finally { l.close(); m.close() }
})

// A fake tmux and ps: sessions, panes and each pid's environment.
function fakeExec({ sessions, envByPid }) {
  return (cmd, args) => {
    if (cmd === 'tmux' && args[0] === 'ls') return Object.keys(sessions).map(name => `${name} $${name.length}`).join('\n') + '\n'
    if (cmd === 'tmux' && args[0] === 'list-panes') {
      assert.ok(args.includes('-s'), 'every window of the session is listed')
      const name = args[args.indexOf('-t') + 1].replace(/^=/, '')
      return sessions[name].map(([win, pane, pid]) => `${win} ${pane} ${pid}`).join('\n') + '\n'
    }
    if (cmd === 'ps' && args.includes('lstart=')) { const pid = args.at(-1); return envByPid[pid] === undefined ? '' : 'Wed Nov 11 09:00:00 2026\n' }
    if (cmd === 'ps' && args.includes('-E')) return `node bot.mjs ${envByPid[args.at(-1)] || ''}\n`
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
  }
}
const botInput = { bots: [{ fleetId: 'fleet:bot', session: 'example-bot' }] }

test('observation requires the session to exist and its process to declare the bot\'s own FLEET_ID', () => {
  const good = { sessions: { 'example-bot': [['@1', '%1', '101']] }, envByPid: { 101: 'FLEET_ID=fleet:bot' } }
  assert.equal(observe(botInput, fakeExec(good)).sessions['example-bot'].panes[0].fleetId, 'fleet:bot')
  assert.throws(() => observe(botInput, fakeExec({ sessions: {}, envByPid: {} })), /tmux session example-bot does not exist/)
  assert.throws(() => observe(botInput, fakeExec({ ...good, envByPid: { 101: '' } })), /declares no FLEET_ID/)
  assert.throws(() => observe(botInput, fakeExec({ ...good, envByPid: { 101: 'FLEET_ID=fleet:stale-a' } })), /declares fleet:stale-a, expected fleet:bot/)
  assert.throws(() => observe(botInput, fakeExec({ ...good, sessions: { 'example-bot': [['@1', '%1', '101']], 'example-bot-mint1234': [] } })), /extra sessions beside the bots: example-bot-mint1234/)
})

test('a changed pid or start time is a different process', () => {
  const base = { sessions: { 'example-bot': { sessionId: '$1', panes: [{ windowId: '@1', paneId: '%1', pid: '101', started: 'A', fleetId: 'fleet:bot' }] } } }
  assertSameProcesses(base, structuredClone(base))
  const restarted = structuredClone(base); restarted.sessions['example-bot'].panes[0].pid = '102'
  assert.throws(() => assertSameProcesses(base, restarted), /example-bot changed/)
})

test('job readiness needs a running pid of the right process and a ready line logged since the edit', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-stale-jobs-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const daemonLog = path.join(dir, 'daemon.log')
  const input = { daemonLog, jobs: [{ target: 'gui/501/example.daemon', processPattern: 'fleet-daemon.mjs', readyLine: 'daemon-ready pid=' }] }
  const exec = pid => (cmd, args) => {
    if (cmd === 'launchctl') return pid ? `example.daemon = {\n\tpid = ${pid}\n}` : 'example.daemon = {\n}'
    if (cmd === 'ps') return 'node fleet-daemon.mjs\n'
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`)
  }
  fs.writeFileSync(daemonLog, '2026-11-11T10:00:00.000Z [daemon] daemon-ready pid=500 server=x\n')
  assert.throws(() => assertJobsRunning(input, '2026-11-11T09:00:00.000Z', exec(null)), /has no running pid/)
  assert.throws(() => assertJobsRunning(input, '2026-11-11T11:00:00.000Z', exec('500')), /has not logged "daemon-ready pid=500"/)
  assertJobsRunning(input, '2026-11-11T09:00:00.000Z', exec('500'))
})

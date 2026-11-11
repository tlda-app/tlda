import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import { PermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { projectJsonlAgentsFromProcessBindings } from './jsonl-local-bindings.mjs'

function createLedger(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tlda-activity-binding-'))
  const ledger = new PermissionLedger(path.join(dir, 'ledger.db'))
  t.after(async () => {
    await ledger.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const insert = ledger.db.prepare(`
    INSERT INTO permission_grants
      (id, permission_grant, updated_at, source, tmux_session, daemon_key, dead)
    VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'test', ?, ?, ?)
  `)
  return {
    ledger,
    add(id, { session = 'fleet-test', daemon = 'machine:testing', dead = 0, grant = '"cwd"' } = {}) {
      insert.run(id, grant, session, daemon, dead)
    },
  }
}

test('point lookup preserves exact ID/daemon and live non-NULL-session membership', t => {
  const { ledger, add } = createLedger(t)
  add('fleet:live')
  add('fleet:dead', { dead: 1 })
  add('fleet:unbound', { session: null })
  add('fleet:empty-session', { session: '' })
  add('fleet:other', { daemon: 'machine:preview' })
  add('fleet:empty-daemon', { daemon: '' })
  add(' fleet:spaced ')
  add('')
  add('123')
  const rows = ledger.listProcessBindings()
  const summaries = ledger.listProcessBindingSummaries()
  const cases = [
    ['fleet:live', 'machine:testing'], ['fleet:dead', 'machine:testing'],
    ['fleet:unbound', 'machine:testing'], ['fleet:empty-session', 'machine:testing'],
    ['fleet:other', 'machine:testing'], ['fleet:other', 'machine:preview'],
    ['fleet:absent', 'machine:testing'], [' fleet:live ', 'machine:testing'],
    [' fleet:spaced ', 'machine:testing'], ['fleet:spaced', 'machine:testing'],
    ['', 'machine:testing'], ['fleet:live', ' machine:testing '],
    ['fleet:empty-daemon', ''], ['123', 'machine:testing'],
  ]
  for (const [id, daemon] of cases) {
    assert.deepEqual(ledger.getProcessBinding(id, daemon),
      rows.find(row => row.id === id && row.daemonKey === daemon) || null,
      JSON.stringify([id, daemon]))
    assert.deepEqual(ledger.getProcessBindingSummary(id, daemon),
      summaries.find(row => row.id === id && row.daemonKey === daemon) || null,
      JSON.stringify([id, daemon]))
  }
  assert.equal(ledger.getProcessBinding('fleet:empty-session', 'machine:testing').tmuxSession, null)
  for (const invalid of [undefined, null, 123, false, {}, new String('fleet:live')]) {
    assert.equal(ledger.getProcessBinding(invalid, 'machine:testing'), null)
    assert.equal(ledger.getProcessBinding('fleet:live', invalid), null)
    assert.equal(ledger.getProcessBindingSummary(invalid, 'machine:testing'), null)
    assert.equal(ledger.getProcessBindingSummary('fleet:live', invalid), null)
  }
})

test('point lookup decodes only its selected row and leaves roster reads unchanged', t => {
  const { ledger, add } = createLedger(t)
  add('fleet:selected')
  for (let i = 0; i < 100; i++) add(`fleet:other-${i}`)
  const parseRow = ledger.parseRow.bind(ledger)
  const decoded = []
  ledger.parseRow = row => {
    if (row) decoded.push(row.id)
    return parseRow(row)
  }
  assert.equal(ledger.getProcessBinding('fleet:selected', 'machine:testing').id, 'fleet:selected')
  assert.deepEqual(decoded, ['fleet:selected'])
  decoded.length = 0
  assert.equal(ledger.getProcessBinding('fleet:absent', 'machine:testing'), null)
  assert.deepEqual(decoded, [])
  assert.equal(ledger.listProcessBindings().length, 101)
  assert.equal(decoded.length, 101)
})

test('the binding read returns the same rows without their grants, and parses none', t => {
  // The daemon's hot read. `getAgents` for the jsonl ingestor, the Goose and
  // Gemini supervisors, the status scan and inspectIdle all resolve to it, and
  // none of them looks at a permission grant. Measured on the live ledger
  // (6,582 rows, 2026-10-30): selecting and parsing every grant costs 219 to
  // 731ms per call against 80 to 185ms without, synchronously, which is what
  // put an ephemeral RPC reply behind the server's 8s capture-pane timeout.
  const { ledger, add } = createLedger(t)
  add('fleet:one', { session: 'fleet-one' })
  add('fleet:two', { session: 'fleet-two', daemon: 'machine:preview' })
  add('fleet:unbound', { session: null })
  add('fleet:gone', { dead: 1 })

  const parseRow = ledger.parseRow.bind(ledger)
  const parsed = []
  ledger.parseRow = row => { if (row) parsed.push(row.id); return parseRow(row) }

  const summaries = ledger.listProcessBindingSummaries()
  assert.deepEqual(parsed, [], 'the binding read must not decode a grant')
  assert.deepEqual(summaries.map(row => row.id), ['fleet:one', 'fleet:two'])
  for (const row of summaries) {
    assert.equal(Object.hasOwn(row, 'permissionGrant'), false, `${row.id} carries a grant`)
  }

  const full = ledger.listProcessBindings()
  assert.deepEqual(summaries, full.map(({ permissionGrant, ...binding }) => binding),
    'the two reads must agree on every binding field')
})

test('one corrupt grant does not stop the daemon reading which processes exist', t => {
  // listProcessBindings refuses the whole read for an invalid grant, which is
  // right when the caller is about to authorize something. The daemon asking
  // which agents have processes is not authorizing anything, and losing every
  // process fact over one malformed row would be the wrong failure.
  const { ledger, add } = createLedger(t)
  add('fleet:valid', { session: 'fleet-valid' })
  add('fleet:invalid-json', { session: 'fleet-invalid', grant: '{' })

  assert.throws(() => ledger.listProcessBindings(), SyntaxError)
  assert.deepEqual(ledger.listProcessBindingSummaries().map(row => row.id),
    ['fleet:invalid-json', 'fleet:valid'])
  assert.equal(ledger.getProcessBindingSummary('fleet:invalid-json', 'machine:testing').id, 'fleet:invalid-json')
})

test('invalid selected grants still fail; unrelated corrupt rows do not fail a point lookup', t => {
  const { ledger, add } = createLedger(t)
  add('fleet:valid')
  add('fleet:invalid-json', { grant: '{' })
  add('fleet:invalid-grant', { grant: '{}' })
  assert.equal(ledger.getProcessBinding('fleet:valid', 'machine:testing').id, 'fleet:valid')
  assert.throws(() => ledger.getProcessBinding('fleet:invalid-json', 'machine:testing'), SyntaxError)
  assert.throws(() => ledger.getProcessBinding('fleet:invalid-grant', 'machine:testing'),
    error => error.code === 'SPAWN_PERMISSION_LEDGER_INVALID_GRANT')
  assert.throws(() => ledger.listProcessBindings(),
    error => error.code === 'SPAWN_PERMISSION_LEDGER_INVALID_GRANT')
})

test('the point query uses the existing primary key while the roster query scans', t => {
  const { ledger, add } = createLedger(t)
  add('fleet:live')
  const explain = statement => ledger.db.prepare(`EXPLAIN QUERY PLAN ${statement.source}`)
  const point = explain(ledger._getProcessBinding).all('fleet:live', 'machine:testing')
  const roster = explain(ledger._list).all()
  assert.ok(point.some(row => /SEARCH permission_grants USING INDEX sqlite_autoindex_permission_grants_1 \(id=\?\)/.test(row.detail)))
  assert.ok(roster.some(row => /SCAN permission_grants/.test(row.detail)))
})

test('actual bufferActivity uses the point lookup and preserves admission/cache conditions', t => {
  const { ledger, add } = createLedger(t)
  add('fleet:live')
  add('fleet:empty-session', { session: '' })
  add('fleet:dead', { dead: 1 })
  add('fleet:unbound', { session: null })
  add('fleet:other', { daemon: 'machine:preview' })
  ledger.listProcessBindings = () => { throw new Error('activity must not scan the roster') }
  ledger.listProcessBindingSummaries = () => { throw new Error('activity must not scan the roster summaries') }
  const source = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('function bufferActivity(')
  const end = source.indexOf('\nfunction bufferHistoricalActivity(', start)
  assert.ok(start >= 0 && end > start)
  const cache = new Map()
  const admitted = []
  const sent = []
  const resolvedPaths = []
  let pointReads = 0
  const pointLookup = ledger.getProcessBinding.bind(ledger)
  ledger.getProcessBinding = (...args) => { pointReads++; return pointLookup(...args) }
  const bufferActivity = runInNewContext(`(${source.slice(start, end)})`, {
    permissionLedger: ledger, projectJsonlAgentsFromProcessBindings, MACHINE_ID: 'machine', ACTIVE_ENV: 'testing', path,
    currentJsonlBindingAgents() { throw new Error('activity must not project the full fleet') },
    agents: [{ id: 'fleet:live', cwd: '/server-fallback' }], alivenessCache: cache, admitEvidence: value => admitted.push(value),
    sourceSync: { sourceFileForAbsolutePath(file) { resolvedPaths.push(file); return null } },
    daemonActivityDeliveryCounters: { record() {} }, ACTIVITY_DELIVERY_STAGES: { JSONL_EXTRACTED: 'extracted' },
    sendMsg: value => sent.push(value), ACTIVITY_HEALTH_OK: 'ok',
    ACTIVITY_HEALTH_BOUNDARIES: { LAST_ACTIVITY: 'last-activity' },
    sendActivityEvents: (id, events) => ({ id, count: events.length }),
  })
  for (const id of ['fleet:live', 'fleet:empty-session', 'fleet:dead', 'fleet:unbound', 'fleet:other', 'fleet:absent']) {
    const result = bufferActivity(id, [{ tool: 'Bash' }])
    assert.equal(result.id, id)
    assert.equal(result.count, 1)
  }
  assert.deepEqual(admitted.map(row => row.agentId), ['fleet:live', 'fleet:empty-session'])
  assert.ok(admitted.every(row => row.source === 'transcript' && row.tool === 'Bash'))
  assert.deepEqual([...cache.keys()], ['fleet-test'])
  assert.equal(sent.length, 6)
  assert.equal(pointReads, 6)

  ledger.db.prepare('UPDATE permission_grants SET session_id = ?, session_kind = ?, cwd = ? WHERE id = ?')
    .run('live-session', 'codex', '/bound-checkout', 'fleet:live')
  pointReads = 0
  bufferActivity('fleet:live', [
    { tool: 'Read', input: { file_path: 'decks/one.qmd' } },
    { tool: 'Read', input: { file_path: 'decks/two.qmd' } },
  ])
  assert.equal(pointReads, 1, 'one binding read for the entire batch')
  assert.deepEqual(resolvedPaths, ['/bound-checkout/decks/one.qmd', '/bound-checkout/decks/two.qmd'])
  // Preserve the old projection's eligibility rule: an incomplete process
  // binding must still use the roster cwd, even if it carries its own cwd.
  ledger.db.prepare('UPDATE permission_grants SET session_kind = NULL WHERE id = ?').run('fleet:live')
  bufferActivity('fleet:live', [{ tool: 'Read', input: { file_path: 'fallback.qmd' } }])
  assert.equal(resolvedPaths.at(-1), '/server-fallback/fallback.qmd')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { cutoverCheck } from './daemon-cutover-check.mjs'
import { spawn } from 'node:child_process'
import { daemonSingletonLockPath } from '../agent-runtime/singleton-lock.mjs'

const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const where = dir => ({ configDir: dir, envName: 'testing', machineId: 'mini' })

// The columns the pre-broker outbox (daemon/outbox.mjs, before the broker) used
// for what is waiting: a row is waiting until delivered (deleted) or dead-lettered.
function oldOutbox(dir, rows) {
  const db = new Database(join(dir, 'daemon-outbox.testing.sqlite'))
  db.exec('CREATE TABLE daemon_outbox (id TEXT PRIMARY KEY, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, dead_lettered_at TEXT)')
  for (const [id, type, deadAt] of rows) db.prepare('INSERT INTO daemon_outbox VALUES (?, ?, ?, ?, ?)').run(id, type, '{}', `2026-10-24T20:0${id}:00Z`, deadAt)
  db.close()
  return join(dir, 'daemon-outbox.testing.sqlite')
}

test('the old outbox passes only with the daemon stopped and nothing waiting', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = oldOutbox(dir, [['1', 'activity-event', null], ['2', 'terminal-chat', '2026-10-24T20:05:00Z']])
  const before = digest(file)
  const waiting = cutoverCheck({ which: 'old', ...where(dir) })
  assert.equal(waiting.ok, false)
  assert.equal(waiting.pending, 1, 'a dead-lettered row is not waiting')
  assert.deepEqual({ ...waiting.oldest }, { kind: 'activity-event', at: '2026-10-24T20:01:00Z' })
  assert.equal(digest(file), before, 'the store is not changed')

  const db = new Database(file); db.prepare("DELETE FROM daemon_outbox WHERE id = '1'").run(); db.close()
  assert.equal(cutoverCheck({ which: 'old', ...where(dir) }).ok, true)
})

test('a running daemon is refused whatever its store holds', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A daemon is another process holding this environment's lock.
  const lockPath = daemonSingletonLockPath({ configDir: dir, origin: 'mini:testing' })
  const daemon = spawn(process.execPath, ['--input-type=module', '-e', `
    import { acquireSingletonLock } from ${JSON.stringify(new URL('../agent-runtime/singleton-lock.mjs', import.meta.url).href)}
    const lock = acquireSingletonLock({ lockPath: ${JSON.stringify(lockPath)}, installPath: '/srv/tlda/daemon', origin: 'mini:testing' })
    console.log(lock.ok ? 'locked' : 'refused')
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => daemon.kill('SIGKILL'))
  await new Promise((resolve, reject) => {
    daemon.stdout.on('data', chunk => String(chunk).includes('locked') ? resolve() : reject(new Error(String(chunk))))
    daemon.once('exit', code => reject(new Error(`lock holder exited ${code}`)))
  })
  const report = cutoverCheck({ which: 'new', ...where(dir) })
  assert.equal(report.ok, false)
  assert.equal(report.daemonRunning, true)
  assert.equal(report.pending, 0)
})

test('the broker buffer is checked the same way before a rollback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual([cutoverCheck({ which: 'new', ...where(dir) }).ok, cutoverCheck({ which: 'new', ...where(dir) }).store], [true, 'absent'])
  const db = new Database(join(dir, 'daemon-broker-buffer.testing.sqlite'))
  db.exec('CREATE TABLE broker_buffer (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, msg_id TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL)')
  db.prepare('INSERT INTO broker_buffer (subject, msg_id, payload, created_at) VALUES (?, ?, ?, ?)').run('up.mini:testing.other', 'op-1', '{}', 1792870000000)
  db.close()
  const report = cutoverCheck({ which: 'new', ...where(dir) })
  assert.deepEqual([report.ok, report.pending, report.oldest.kind], [false, 1, 'up.mini:testing.other'])
})

test('a store that cannot be read is a refusal, not a zero, and is left alone', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cutover-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'daemon-broker-buffer.testing.sqlite')
  writeFileSync(file, 'not a database')
  const report = cutoverCheck({ which: 'new', ...where(dir) })
  assert.equal(report.ok, false)
  assert.equal(report.pending, null)
  assert.match(report.store, /^unreadable/)
  assert.equal(readFileSync(file, 'utf8'), 'not a database')
})

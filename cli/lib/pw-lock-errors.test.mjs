// Lock error contract: contention and a broken lock file must be told apart.
//
// tryLock/lockWithWait report a live holder as contention (filesystemError
// null, queueing preserved) and an unwritable lock path inline with the path
// (failing fast instead of burning the queue budget). Mutual exclusion is
// checked sequentially and under a concurrent race; the race asserts only
// settled-state properties, since check-then-write atomicity is pre-existing
// behavior this repair deliberately does not change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync, spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

process.env.TLDA_PW_SESSION = 'shared'
const { tryLock, lockWithWait } = await import('./pw.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const LOCK_SCRIPT = join(HERE, '..', '..', 'bin', 'pw-lock.sh')
const REPO_ROOT = join(HERE, '..', '..')

function runLock(args, lockPath) {
  return spawnSync('bash', [LOCK_SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TLDA_PW_LOCK: lockPath },
  })
}

function tmpLock(name) {
  const dir = mkdtempSync(join(tmpdir(), name))
  return join(dir, '.pw.lock')
}

test('pw-lock.sh: second agent sees LOCKED while a live holder owns the lock', () => {
  const lock = tmpLock('pw-lock-held-')
  const first = runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock)
  assert.equal(first.status, 0)
  const second = runLock(['acquire', 'agent-b', '--pid', String(process.pid)], lock)
  assert.equal(second.status, 1)
  assert.match(second.stderr, /LOCKED by agent-a/)
})

test('pw-lock.sh: release by the holder frees the lock for the next agent', () => {
  const lock = tmpLock('pw-lock-free-')
  assert.equal(runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock).status, 0)
  assert.equal(runLock(['release', 'agent-a'], lock).status, 0)
  const next = runLock(['acquire', 'agent-b', '--pid', String(process.pid)], lock)
  assert.equal(next.status, 0)
  assert.match(next.stdout, /acquired by agent-b/)
})

test('pw-lock.sh: concurrent racers settle to one holder line; a contender then sees LOCKED', async () => {
  const lock = tmpLock('pw-lock-race-')
  const racers = ['r1', 'r2', 'r3', 'r4'].map(
    who =>
      new Promise(resolve => {
        const child = spawn('bash', [LOCK_SCRIPT, 'acquire', who, '--pid', String(process.pid)], {
          env: { ...process.env, TLDA_PW_LOCK: lock },
        })
        let out = ''
        child.stdout.on('data', d => (out += d))
        child.stderr.on('data', d => (out += d))
        child.on('close', code => resolve({ who, code, out }))
      }),
  )
  const results = await Promise.all(racers)
  for (const r of results) assert.ok(r.code === 0 || r.code === 1, `${r.who} exited ${r.code}: ${r.out}`)
  assert.ok(
    results.some(r => /acquired by/.test(r.out)),
    'at least one racer must acquire',
  )
  // Settle: whatever the race produced, a live holder blocks a contender and
  // a free lock admits one — decided by reading the settled file, not assumed.
  const status = runLock(['status'], lock)
  assert.equal(status.status, 0)
  const contender = runLock(['acquire', 'contender', '--pid', String(process.pid)], lock)
  if (status.stdout.trim() === 'unlocked') {
    assert.equal(contender.status, 0)
  } else {
    assert.equal(contender.status, 1)
    assert.match(contender.stderr, /LOCKED by/)
    assert.match(readFileSync(lock, 'utf8'), /^[^\t\n]+\t\d+\t\d+\n$/)
  }
})

test('pw-lock.sh: an unwritable lock path exits 3 naming the path, not 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-lock-deny-'))
  const lock = join(dir, '.pw.lock')
  mkdirSync(lock) // a directory where the lock file goes: every write fails
  const r = runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock)
  assert.equal(r.status, 3)
  assert.match(r.stderr, /cannot write lock file/)
  assert.ok(r.stderr.includes(lock))
})

test('tryLock reports contention without a filesystem error', () => {
  const lock = tmpLock('pw-lock-tryheld-')
  const held = runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock)
  assert.equal(held.status, 0)
  const r = tryLock(REPO_ROOT, 'agent-b', lock)
  assert.equal(r.ok, false)
  assert.equal(r.filesystemError, null)
  assert.match(r.detail, /LOCKED by agent-a/)
})

test('tryLock reports a filesystem failure inline with the path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-lock-trydeny-'))
  const lock = join(dir, '.pw.lock')
  mkdirSync(lock)
  const r = tryLock(REPO_ROOT, 'agent-b', lock)
  assert.equal(r.ok, false)
  assert.ok(r.filesystemError)
  assert.match(r.filesystemError, /cannot write lock file/)
  assert.ok(r.filesystemError.includes(lock))
})

test('lockWithWait fails fast on a filesystem error instead of queueing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-lock-fast-'))
  const lock = join(dir, '.pw.lock')
  mkdirSync(lock)
  const start = Date.now()
  const r = lockWithWait(REPO_ROOT, 'agent-b', 20000, lock)
  assert.equal(r.ok, false)
  assert.ok(r.filesystemError)
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start}ms, should not burn the queue budget`)
})

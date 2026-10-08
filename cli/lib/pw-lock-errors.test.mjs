// Lock errors must tell contention apart from a broken lock file.
//
// Measured 2026-10-08: a fenced agent's pool acquire failed six times with
// "another agent is mid-verb" while the pool was provably free — the wrapper
// discarded pw-lock.sh's write error and the status fallback read "unlocked".
// A filesystem failure must surface inline (and fail fast, not burn the 20s
// queue budget retrying an EPERM); real contention keeps queueing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

process.env.TLDA_PW_SESSION = 'shared'
const { tryLock, lockWithWait } = await import('./pw.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const LOCK_SCRIPT = join(HERE, '..', '..', 'bin', 'pw-lock.sh')

function runLock(args, lockPath) {
  return spawnSync('bash', [LOCK_SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, TLDA_PW_LOCK: lockPath },
  })
}

// A fake repo root whose bin/pw-lock.sh is the real script, so the wrapper's
// lock file lands in tmp instead of the checkout.
function fakeRepoRoot() {
  const root = mkdtempSync(join(tmpdir(), 'pw-lock-root-'))
  mkdirSync(join(root, 'bin'))
  symlinkSync(LOCK_SCRIPT, join(root, 'bin', 'pw-lock.sh'))
  return root
}

test('pw-lock.sh: second agent sees LOCKED while a live holder owns the lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-lock-held-'))
  const lock = join(dir, '.pw.lock')
  const first = runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock)
  assert.equal(first.status, 0)
  const second = runLock(['acquire', 'agent-b', '--pid', String(process.pid)], lock)
  assert.equal(second.status, 1)
  assert.match(second.stderr, /LOCKED by agent-a/)
})

test('pw-lock.sh: release by the holder frees the lock for the next agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-lock-free-'))
  const lock = join(dir, '.pw.lock')
  assert.equal(runLock(['acquire', 'agent-a', '--pid', String(process.pid)], lock).status, 0)
  assert.equal(runLock(['release', 'agent-a'], lock).status, 0)
  const next = runLock(['acquire', 'agent-b', '--pid', String(process.pid)], lock)
  assert.equal(next.status, 0)
  assert.match(next.stdout, /acquired by agent-b/)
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
  const root = fakeRepoRoot()
  const lock = join(root, '.pw.lock')
  writeFileSync(lock, `agent-a\t${Math.floor(Date.now() / 1000)}\t${process.pid}\n`)
  const r = tryLock(root, 'agent-b')
  assert.equal(r.ok, false)
  assert.equal(r.filesystemError, null)
  assert.match(r.detail, /LOCKED by agent-a/)
})

test('tryLock reports a filesystem failure inline with the path', () => {
  const root = fakeRepoRoot()
  mkdirSync(join(root, '.pw.lock'))
  const r = tryLock(root, 'agent-b')
  assert.equal(r.ok, false)
  assert.ok(r.filesystemError)
  assert.match(r.filesystemError, /cannot write lock file/)
  assert.ok(r.filesystemError.includes(join(root, '.pw.lock')))
})

test('lockWithWait fails fast on a filesystem error instead of queueing', () => {
  const root = fakeRepoRoot()
  mkdirSync(join(root, '.pw.lock'))
  const start = Date.now()
  const r = lockWithWait(root, 'agent-b', 20000)
  assert.equal(r.ok, false)
  assert.ok(r.filesystemError)
  assert.ok(Date.now() - start < 5000, `took ${Date.now() - start}ms, should not burn the queue budget`)
})

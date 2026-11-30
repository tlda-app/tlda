import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { shadowDiff } from '../server/routes/history.mjs'

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-diff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q'); git('config', 'user.email', 'probe@example.com'); git('config', 'user.name', 'probe')
  writeFileSync(join(dir, 'a.txt'), 'one\n'); git('add', '.'); git('commit', '-qm', 'one')
  const ref1 = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(dir, 'big.txt'), Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n') + '\n')
  git('add', '.'); git('commit', '-qm', 'two')
  return { dir, ref1, ref2: git('rev-parse', 'HEAD') }
}

test('a diff within the limit is returned whole', async t => {
  const { dir, ref1, ref2 } = repo(t)
  const diff = await shadowDiff(dir, ref1, ref2)
  assert.match(diff, /\+two/)
  assert.match(diff, /\+line 3999/)
})

test('a diff over the limit is refused as too large with its size, not a bare buffer failure', async t => {
  const { dir, ref1, ref2 } = repo(t)
  const error = await shadowDiff(dir, ref1, ref2, { maxBytes: 4096 }).then(() => null, e => e)
  assert.ok(error, 'expected a refusal')
  assert.equal(error.tooLarge?.error, 'diff too large')
  assert.equal(error.tooLarge.retryable, false)
  assert.equal(error.tooLarge.limitBytes, 4096)
  assert.equal(error.tooLarge.files, 2)
  assert.equal(error.tooLarge.insertions, 4001)
  assert.equal(error.tooLarge.largest[0].path, 'big.txt')
})

test('an unknown ref is still an ordinary failure, not a size refusal', async t => {
  const { dir, ref1 } = repo(t)
  const error = await shadowDiff(dir, ref1, 'deadbeef').then(() => null, e => e)
  assert.ok(error)
  assert.equal(error.tooLarge, undefined)
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareFlyReaderRevision } from '../cli/lib/config-apply-fly-readers.mjs'

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('direct apply transfers missing source objects without advancing the deployed ref', t => {
  const root = mkdtempSync(join(tmpdir(), 'reader-revision-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), target = join(root, 'course')
  execFileSync('git', ['init', '--initial-branch=main', source], { stdio: 'ignore' })
  git(source, '-c', 'user.name=Revision test', '-c', 'user.email=revision@example.invalid', 'commit', '--allow-empty', '-m', 'deployed')
  execFileSync('git', ['clone', '--bare', source, target], { stdio: 'ignore' })
  const previousRevision = git(target, 'rev-parse', 'refs/heads/main')
  git(source, '-c', 'user.name=Revision test', '-c', 'user.email=revision@example.invalid', 'commit', '--allow-empty', '-m', 'prepared')
  const sourceRevision = git(source, 'rev-parse', 'HEAD')
  const operation = { canonicalRepo: source, deployRoot: root, deployment: 'course', sourceRevision, previousRevision }
  assert.notEqual(spawnSync('git', ['-C', target, 'cat-file', '-e', sourceRevision]).status, 0)
  const refs = git(target, 'show-ref')
  prepareFlyReaderRevision(operation)
  assert.equal(git(target, 'cat-file', '-t', sourceRevision), 'commit')
  assert.equal(git(target, 'show-ref'), refs)
  assert.equal(existsSync(join(target, 'FETCH_HEAD')), false)
  assert.throws(() => prepareFlyReaderRevision({ ...operation, previousRevision: sourceRevision }), /revision changed/)
  assert.throws(() => prepareFlyReaderRevision({ ...operation, sourceRevision: previousRevision }), /revision changed/)
  // The same final compare-and-swap that failed in the attended apply now works.
  git(target, 'update-ref', 'refs/heads/main', sourceRevision, previousRevision)
  assert.equal(git(target, 'rev-parse', 'refs/heads/main'), sourceRevision)
})

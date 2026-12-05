// Executor workspaces share one object pool: fetched objects land in the pool,
// each workspace reads them through its alternate, and its refs and build
// inputs are what a private fetch would have given it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './build-executor-run.mjs'
import { dropPoolRefs, ensurePool, fetchThroughPool, poolDirOf } from './executor-object-pool.mjs'

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
const git = (gitDir, ...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env }).trim()
const counts = gitDir => Object.fromEntries(git(gitDir, 'count-objects', '-v').split('\n').map(line => line.split(': ')).map(([k, v]) => [k, Number(v)]))

function server(root) {
  const dir = join(root, 'server.git')
  execFileSync('git', ['init', '--bare', '--quiet', dir])
  git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  const blob = content => execFileSync('git', ['--git-dir', dir, 'hash-object', '-w', '--stdin'], { input: content, encoding: 'utf8', env }).trim()
  const tree = (name, content) => execFileSync('git', ['--git-dir', dir, 'mktree'], { input: `100644 blob ${blob(content)}\t${name}\n`, encoding: 'utf8', env }).trim()
  const commit = (treeId, parent, message) => git(dir, 'commit-tree', treeId, ...(parent ? ['-p', parent] : []), '-m', message)
  const base = commit(tree('course.qmd', 'the shared course history\n'.repeat(2000)), null, 'course history')
  const one = commit(tree('chapter-one.qmd', 'one'), base, 'chapter one accepted')
  const two = commit(tree('chapter-two.qmd', 'two'), base, 'chapter two accepted')
  const building = commit(tree('chapter-one.qmd', 'one, edited'), one, 'the revision being built: no ref names it')
  git(dir, 'update-ref', 'refs/tlda/source/chapter-one', one)
  git(dir, 'update-ref', 'refs/tlda/source/chapter-two', two)
  return { dir, base, one, two, building }
}

test('two projects fetched through the pool store their objects once, and each workspace builds from the same refs and trees', async t => {
  const root = mkdtempSync(join(tmpdir(), 'executor-object-pool-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = server(root)
  const poolDir = poolDirOf(join(root, 'executor-cache'))
  mkdirSync(poolDir, { recursive: true })
  await ensurePool(poolDir, run)
  assert.equal(git(poolDir, 'config', 'gc.auto'), '0')
  assert.equal(git(poolDir, 'config', 'gc.pruneExpire'), 'never')

  const workspaces = {}
  for (const [project, revision] of [['chapter-one', origin.building], ['chapter-two', origin.two]]) {
    const gitDir = join(root, 'executor-cache', project, '.source-lifecycle', 'git')
    execFileSync('git', ['init', '--bare', '--quiet', gitDir])
    await fetchThroughPool({ gitDir, poolDir, project, remote: origin.dir, revision, buildingRef: `refs/tlda/executor-building/${project}`, run })
    workspaces[project] = gitDir
  }

  for (const gitDir of Object.values(workspaces)) {
    const own = counts(gitDir)
    assert.equal(own.count + own['in-pack'], 0, 'the workspace stores no objects of its own')
  }
  assert.ok(counts(poolDir)['in-pack'] + counts(poolDir).count > 0, 'the objects are in the pool')

  const one = workspaces['chapter-one']
  // The unadvertised revision, fetched by SHA, is there and is what the build names.
  assert.equal(git(one, 'cat-file', '-t', origin.building), 'commit')
  assert.equal(git(one, 'rev-parse', 'refs/tlda/executor-building/chapter-one'), origin.building)
  assert.equal(git(one, 'rev-parse', 'refs/tlda/source/chapter-one'), origin.one)
  assert.equal(git(one, 'rev-parse', `${origin.building}^{tree}`), git(origin.dir, 'rev-parse', `${origin.building}^{tree}`))
  assert.equal(git(one, 'merge-base', '--is-ancestor', origin.one, origin.building), '')
  // The same server refs a private fetch would have brought.
  assert.deepEqual(git(one, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/source'),
    git(origin.dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/source'))

  // A reclaimed project's pool refs go; the other project's stay, and no object is removed.
  const before = counts(poolDir)
  assert.equal(await dropPoolRefs(poolDir, 'chapter-one', run), 3)
  assert.equal(git(poolDir, 'for-each-ref', '--format=%(refname)', 'refs/pool/chapter-one/'), '')
  assert.notEqual(git(poolDir, 'for-each-ref', '--format=%(refname)', 'refs/pool/chapter-two/'), '')
  assert.deepEqual(counts(poolDir), before, 'dropping refs prunes nothing')
  assert.equal(git(workspaces['chapter-two'], 'cat-file', '-t', origin.two), 'commit')
})

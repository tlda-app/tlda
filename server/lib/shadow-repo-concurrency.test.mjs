import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { commitSnapshot, shadowRepoDir } from './shadow-repo.mjs'
import { closeProjectStore, createProject, initProjectStore, liveProjectDir, setProjectPathOverride, sourceLifecycleStore } from './project-store.mjs'

// Two builds of one project can snapshot together — nothing serializes
// same-project builds and a superseded build snapshots before it learns it
// lost. On 2026-09-29 a three-commit burst did exactly that to the course
// book and the loser's copy died `EEXIST mkdir .../shadow-repo/figs`:
// `cp` creates each destination non-atomically, so two copies to one
// directory race. The only directory-valued destinations are materialized
// links-to-directories, which is why the error always named the links.
//
// These tests race real `commitSnapshot` calls the way the burst did: a
// revision carrying links-to-directories, and an executor-shaped source
// tree with the links materialized to real dirs.
const projectsRoot = mkdtempSync(join(tmpdir(), 'tlda-shadow-race-'))
await initProjectStore(projectsRoot)

test.after(async () => {
  await closeProjectStore()
  rmSync(projectsRoot, { recursive: true, force: true })
})

function git(gitDir, args, input = null, cwd = null) {
  return execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', input, cwd: cwd || undefined })
}

function writeLinkRevision(gitDir, files, links) {
  const cacheinfo = []
  for (const [path, content] of files) {
    const sha = git(gitDir, ['hash-object', '-w', '--stdin'], content).trim()
    cacheinfo.push(`100644 blob ${sha}\t${path}`)
  }
  for (const [path, target] of links) {
    const sha = git(gitDir, ['hash-object', '-w', '--stdin'], target).trim()
    cacheinfo.push(`120000 blob ${sha}\t${path}`)
  }
  git(gitDir, ['update-index', '--index-info'], cacheinfo.map(line => line + '\n').join(''))
  const tree = git(gitDir, ['write-tree']).trim()
  return git(gitDir, ['commit-tree', tree, '-m', 'source revision']).trim()
}

async function fixture(name) {
  createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const lifecycle = await sourceLifecycleStore(name)
  await lifecycle.gitRepository()
  const gitDir = join(projectsRoot, name, '.source-lifecycle', 'git')

  const figs = Array.from({ length: 10 }, (_, i) => [`lectures/figs/f${i}.txt`, `figure ${i}\n`])
  const data = Array.from({ length: 10 }, (_, i) => [`data/d${i}.csv`, `row ${i}\n`])
  const links = [['figs', 'lectures/figs'], ['chapters/data', '../data']]
  const revA = writeLinkRevision(gitDir, [['index.qmd', '# v1\n'], ...figs, ...data], links)
  const revB = writeLinkRevision(gitDir, [['index.qmd', '# v2\n'], ...figs, ...data], links)

  // The executor's materialized source: links followed, real dirs.
  const instance = mkdtempSync(join(tmpdir(), 'tlda-shadow-race-instance-'))
  const source = join(instance, 'source')
  mkdirSync(join(source, 'figs'), { recursive: true })
  mkdirSync(join(source, 'chapters', 'data'), { recursive: true })
  mkdirSync(join(source, 'lectures', 'figs'), { recursive: true })
  mkdirSync(join(source, 'data'), { recursive: true })
  writeFileSync(join(source, 'index.qmd'), '# v1\n')
  for (const [path, content] of [...figs, ...data]) writeFileSync(join(source, path), content)
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(source, 'figs', `f${i}.txt`), `figure ${i}\n`)
    writeFileSync(join(source, 'chapters', 'data', `d${i}.csv`), `row ${i}\n`)
  }
  setProjectPathOverride(name, instance)
  return { name, instance, revA, revB }
}

function unfixture({ name, instance }) {
  setProjectPathOverride(name, null)
  rmSync(instance, { recursive: true, force: true })
}

test('concurrent snapshots of one project serialize instead of racing EEXIST', async () => {
  const fx = await fixture('book-race')
  const { name, instance, revA, revB } = fx
  try {
    // Sequential first: creates the shadow repo outside the race, so this
    // test measures the snapshot lock rather than first-init.
    const first = await commitSnapshot(name, revA, {})
    assert.equal(first.status, 'committed')

    // Two revisions at once, the way the burst's losers met its winner.
    // The shared instance now carries the new bytes, so exactly one holder
    // finds work to do; the rest serialize behind it and report unchanged.
    // What matters is every caller resolves — no EEXIST, no ENOTEMPTY.
    writeFileSync(join(instance, 'source', 'index.qmd'), '# v2\n')
    const results = await Promise.all([
      commitSnapshot(name, revA, {}),
      commitSnapshot(name, revB, {}),
      commitSnapshot(name, revA, {}),
      commitSnapshot(name, revB, {}),
    ])
    assert.deepEqual(results.map(result => result.status).sort(), ['committed', 'unchanged', 'unchanged', 'unchanged'])

    // And the tree left behind is whole: whatever HEAD is, the worktree
    // matches it exactly — no torn commit from an interleaved add.
    const repoDir = shadowRepoDir(name)
    const shadowGit = join(repoDir, '.git')
    assert.equal(git(shadowGit, ['status', '--porcelain'], null, repoDir).trim(), '')
    assert.doesNotThrow(() => git(shadowGit, ['diff', 'HEAD', '--quiet'], null, repoDir))
    const headIndex = git(shadowGit, ['show', 'HEAD:index.qmd'], null, repoDir).trim()
    assert.equal(readFileSync(join(repoDir, 'index.qmd'), 'utf8').trim(), headIndex)
    assert.equal(readFileSync(join(repoDir, 'figs', 'f3.txt'), 'utf8'), 'figure 3\n')
    assert.equal(readFileSync(join(repoDir, 'chapters', 'data', 'd7.csv'), 'utf8'), 'row 7\n')
    const logCount = Number(git(shadowGit, ['rev-list', '--count', 'HEAD'], null, repoDir).trim())
    assert.ok(logCount >= 3, `expected init plus two versions, saw ${logCount} commits`)
  } finally {
    unfixture(fx)
  }
})

test('a lone snapshot still commits, then reports unchanged', async () => {
  const fx = await fixture('book-lone')
  const { name, revA } = fx
  try {
    assert.equal((await commitSnapshot(name, revA, {})).status, 'committed')
    assert.equal((await commitSnapshot(name, revA, {})).status, 'unchanged')
    assert.equal(
      readFileSync(join(liveProjectDir(name), 'shadow-repo', 'figs', 'f3.txt'), 'utf8'),
      'figure 3\n',
    )
  } finally {
    unfixture(fx)
  }
})

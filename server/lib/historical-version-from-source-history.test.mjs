/**
 * A historical version may live in either of the project's two repositories.
 *
 * The build history starts when a project was linked. A paper written for
 * months before that has revisions the build history has never heard of, and
 * every historical artifact the viewer draws -- the compare column's pages,
 * its page counts, its SyncTeX lookup, the deletion side of the latexdiff
 * overlay -- is extracted by `checkoutSource`. So which repository that
 * function reads is the whole of how far back the comparison can see.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'

import { closeProjectStore, createProject, initProjectStore, projectDir, sourceLifecycleStore } from './project-store.mjs'
import { checkoutSource, historicalRepoDir } from './shadow-repo.mjs'

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  },
}).trim()

/**
 * A project with both histories populated and deliberately disjoint: the
 * manuscript revision exists only in the accepted source history, the build
 * exists only in the build history. That is the real shape -- the two
 * repositories are separate records and neither contains the other.
 */
async function projectWithBothHistories(name) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-two-histories-'))
  await initProjectStore(store)
  createProject({ name, title: name, mainFile: 'main.tex', format: 'latex' })

  // Build history: one shadow commit holding what a build rendered.
  const shadowDir = path.join(projectDir(name), 'shadow-repo')
  fs.mkdirSync(shadowDir, { recursive: true })
  git(shadowDir, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(shadowDir, 'main.tex'), 'the version a build rendered\n')
  git(shadowDir, 'add', '-A')
  git(shadowDir, 'commit', '-q', '-m', 'Build at 1')
  const buildRevision = git(shadowDir, 'rev-parse', 'HEAD')

  // Accepted source history: an author's revision, committed through the
  // project's own revision repository.
  const lifecycle = await sourceLifecycleStore(name)
  const sourceGit = await lifecycle.gitRepository()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-two-histories-work-'))
  git(work, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(work, 'main.tex'), 'the manuscript as the author wrote it\n')
  fs.mkdirSync(path.join(work, 'figures'))
  fs.writeFileSync(path.join(work, 'figures', 'plot.svg'), '<svg/>')
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'The manuscript, months before this project was linked')
  const manuscriptRevision = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', sourceGit.gitDir, 'main:refs/heads/manuscript')

  return { store, work, name, shadowDir, sourceGitDir: sourceGit.gitDir, buildRevision, manuscriptRevision }
}

test('a historical version is found in whichever of the two histories holds it', async t => {
  const fixture = await projectWithBothHistories('two-histories')
  t.after(async () => {
    await closeProjectStore()
    fs.rmSync(fixture.store, { recursive: true, force: true })
    fs.rmSync(fixture.work, { recursive: true, force: true })
  })

  // A build keeps reading from the build history, byte for byte as before:
  // that tree is what a build actually rendered from, which an accepted
  // revision's tree need not be.
  assert.equal(
    await historicalRepoDir('two-histories', fixture.buildRevision),
    fixture.shadowDir,
    'a build must still resolve to the build history',
  )

  // The manuscript revision is the case that could not be reached at all.
  assert.equal(
    await historicalRepoDir('two-histories', fixture.manuscriptRevision),
    fixture.sourceGitDir,
    'a revision only the accepted source history holds must resolve to it',
  )

  // Abbreviated, the way the viewer addresses a version.
  assert.equal(
    await historicalRepoDir('two-histories', fixture.manuscriptRevision.slice(0, 7)),
    fixture.sourceGitDir,
    'a 7-character version must resolve the same way the full hash does',
  )
})

test('checkoutSource extracts a tree the build history has never held', async t => {
  const fixture = await projectWithBothHistories('two-histories-checkout')
  let extracted = null
  t.after(async () => {
    if (extracted) fs.rmSync(extracted, { recursive: true, force: true })
    await closeProjectStore()
    fs.rmSync(fixture.store, { recursive: true, force: true })
    fs.rmSync(fixture.work, { recursive: true, force: true })
  })

  extracted = await checkoutSource('two-histories-checkout', fixture.manuscriptRevision)
  assert.equal(
    fs.readFileSync(path.join(extracted, 'main.tex'), 'utf8'),
    'the manuscript as the author wrote it\n',
    'the extracted tree must be the manuscript revision, not the build',
  )
  assert.ok(
    fs.existsSync(path.join(extracted, 'figures', 'plot.svg')),
    'the whole tree is extracted, so the compile has its figure inputs',
  )
})

test('an unknown version names both histories and what each answered', async t => {
  const fixture = await projectWithBothHistories('two-histories-missing')
  t.after(async () => {
    await closeProjectStore()
    fs.rmSync(fixture.store, { recursive: true, force: true })
    fs.rmSync(fixture.work, { recursive: true, force: true })
  })

  // The reader who needs this message is the one who does not know where the
  // version was looked for, so the message says where.
  await assert.rejects(
    () => historicalRepoDir('two-histories-missing', 'f'.repeat(40)),
    error => {
      assert.match(error.message, /No version f{40} for two-histories-missing/)
      assert.ok(error.message.includes(fixture.shadowDir), 'the build history is named')
      assert.ok(error.message.includes(fixture.sourceGitDir), 'the accepted source history is named')
      return true
    },
  )
})

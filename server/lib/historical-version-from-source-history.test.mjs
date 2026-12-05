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
import { checkoutSource, historicalRepoDir, historicalRenderInput, checkoutHistoricalRenderInput } from './shadow-repo.mjs'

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
  createProject({ name, title: name, documentRoots: ['main.tex'] })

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

test('a historical build reads its originating accepted revision’s named input across repositories', async t => {
  const fixture = await projectWithBothHistories('historical-input')
  const { name, work, shadowDir, sourceGitDir, manuscriptRevision } = fixture
  t.after(async () => {
    await closeProjectStore()
    fs.rmSync(fixture.store, { recursive: true, force: true })
    fs.rmSync(work, { recursive: true, force: true })
  })
  const lifecycle = await sourceLifecycleStore(name)
  git(shadowDir, 'rm', 'main.tex')
  fs.writeFileSync(path.join(shadowDir, 'scratch'), 'projection')
  git(shadowDir, 'add', 'scratch')
  git(shadowDir, 'commit', '-qm', 'Build at 1')
  const version = git(shadowDir, 'rev-parse', 'HEAD')
  const record = (source, seq, result) => {
    lifecycle.recordRevisionAdmission(name, source, seq)
    lifecycle.recordRevisionPhase(name, source, 'version', 'versioned', { shadowVersion: version, ...result })
  }
  record(manuscriptRevision, 2, { disposition: 'committed' })
  await assert.rejects(historicalRenderInput(name, version), /does not name a Tlda-Build-Tree/)
  record(manuscriptRevision, 2, { disposition: 'unchanged', buildReadyAt: 2, forceEmpty: false })
  await assert.rejects(historicalRenderInput(name, version), /producing build unresolved/)
  git(work, 'rm', '-r', 'main.tex', 'figures')
  fs.writeFileSync(path.join(work, 'scratch'), 'accepted projection')
  git(work, 'add', 'scratch')
  git(work, 'commit', '-qm', 'Change scratch\n\nTlda-Build-Tree: ' + manuscriptRevision)
  const accepted = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', sourceGitDir, 'main:refs/heads/manuscript')
  record(accepted, 1, { buildReadyAt: 1, forceEmpty: false })
  const input = await historicalRenderInput(name, version.slice(0, 7))
  assert.equal(input.input, manuscriptRevision)
  assert.equal(input.producerAcceptSeq, 1)
  assert.equal(input.sourceRevision, accepted)
  assert.equal(input.revision, version)
  const extracted = await checkoutHistoricalRenderInput(name, version)
  t.after(() => fs.rmSync(extracted, { recursive: true, force: true }))
  assert.equal(fs.readFileSync(path.join(extracted, 'main.tex'), 'utf8'), 'the manuscript as the author wrote it\n')
  const projection = await checkoutSource(name, version)
  t.after(() => fs.rmSync(projection, { recursive: true, force: true }))
  assert.equal(fs.existsSync(path.join(projection, 'main.tex')), false)
  record('f'.repeat(40), 3, { disposition: 'committed' })
  await assert.rejects(historicalRenderInput(name, version), /2 originating version records/)
})

test('checkout rejects the archive error even when tar extracts successfully', async t => {
  const fixture = await projectWithBothHistories('archive-failure')
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-failure-bin-'))
  const originalPath = process.env.PATH
  t.after(async () => {
    process.env.PATH = originalPath
    await closeProjectStore()
    for (const dir of [bin, fixture.store, fixture.work]) fs.rmSync(dir, { recursive: true, force: true })
  })
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/bin/sh',
    'if [ "$3" = archive ]; then',
    `  "${realGit}" "$@" || exit $?`,
    '  echo "archive stream finalization failed" >&2',
    '  exit 73',
    'fi',
    `exec "${realGit}" "$@"`,
  ].join('\n'), { mode: 0o755 })
  const realTar = execFileSync('which', ['tar'], { encoding: 'utf8' }).trim()
  fs.writeFileSync(path.join(bin, 'tar'), [
    '#!/bin/sh',
    `"${realTar}" "$@" || exit $?`,
    `echo "$3" > "${bin}/extracted"`,
  ].join('\n'), { mode: 0o755 })
  process.env.PATH = bin + path.delimiter + originalPath
  await assert.rejects(checkoutSource(fixture.name, fixture.buildRevision), error => {
    assert.equal(error.code, 73)
    assert.match(error.stderr, /archive stream finalization failed/)
    return true
  })
  const extracted = fs.readFileSync(path.join(bin, 'extracted'), 'utf8').trim()
  assert.equal(fs.existsSync(extracted), false)
})

/**
 * A renamed document stays readable in its own history.
 *
 * The historical compile is handed the project's CURRENT main file, so at any
 * revision older than a rename that path does not exist, latexmk reports
 * `Could not find file 'main.tex'`, and the viewer shows `Shadow unavailable`
 * with an empty compare column -- while the manuscript sits in the
 * checked-out tree the whole time under its former name.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'

import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { historicalMainFile } from './shadow-repo.mjs'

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
 * A project whose document root was renamed, the shape `bregman-duality` has:
 * the manuscript written under one name, carried across to another, then
 * edited further so the two ends are well under git's similarity default.
 */
async function projectWithARenamedRoot(name) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-renamed-root-'))
  await initProjectStore(store)
  createProject({ name, title: name, documentRoots: [{ path: 'main.tex', format: 'latex' }] })

  const lifecycle = await sourceLifecycleStore(name)
  const sourceGit = await lifecycle.gitRepository()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-renamed-root-work-'))
  git(work, 'init', '-q', '-b', 'main')

  // Written under its first name.
  const manuscript = Array.from({ length: 400 }, (_, i) => `\\section{Section ${i}} original manuscript line ${i}`).join('\n')
  fs.writeFileSync(path.join(work, 'old-name.tex'), `${manuscript}\n`)
  fs.writeFileSync(path.join(work, 'figures.tex'), 'shared input\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'The manuscript, under the name it was written with')
  const beforeRename = git(work, 'rev-parse', 'HEAD')

  // Carried across, content untouched: a pure rename.
  git(work, 'mv', 'old-name.tex', 'main.tex')
  git(work, 'commit', '-q', '-m', 'Carry the manuscript across as main.tex')
  const atRename = git(work, 'rev-parse', 'HEAD')

  // Then edited far enough that the two ends are not similar enough for
  // git's 50% rename default -- the condition that makes detection useless.
  fs.writeFileSync(path.join(work, 'main.tex'), `${manuscript.split('\n').slice(0, 40).join('\n')}\nentirely new material\n`)
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'Cut it down to the extracted note')
  const head = git(work, 'rev-parse', 'HEAD')

  git(work, 'push', '-q', sourceGit.gitDir, `main:refs/tlda/source/${name}`)

  return { store, work, name, beforeRename, atRename, head }
}

test('a revision older than the rename resolves to the name it actually carries', async t => {
  const fixture = await projectWithARenamedRoot('renamed-root')
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-renamed-root-tree-'))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [fixture.store, fixture.work, tree]) fs.rmSync(dir, { recursive: true, force: true })
  })

  // The tree as it stood before the rename: the manuscript is there, under
  // its former name, and `main.tex` is nowhere in it.
  execFileSync('sh', ['-c', `git --git-dir "${path.join(fixture.work, '.git')}" archive ${fixture.beforeRename} | tar x -C "${tree}"`])
  assert.equal(fs.existsSync(path.join(tree, 'main.tex')), false, 'the fixture must not contain today\'s name')
  assert.equal(fs.existsSync(path.join(tree, 'old-name.tex')), true, 'the fixture must contain the former name')

  assert.equal(
    await historicalMainFile('renamed-root', fixture.beforeRename, 'main.tex', tree),
    'old-name.tex',
    'the compile must be pointed at the name this revision carries, not today\'s',
  )
})

test('a revision that has today\'s name is answered without consulting git', async t => {
  const fixture = await projectWithARenamedRoot('renamed-root-current')
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-renamed-root-cur-'))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [fixture.store, fixture.work, tree]) fs.rmSync(dir, { recursive: true, force: true })
  })

  execFileSync('sh', ['-c', `git --git-dir "${path.join(fixture.work, '.git')}" archive ${fixture.head} | tar x -C "${tree}"`])
  assert.equal(
    await historicalMainFile('renamed-root-current', fixture.head, 'main.tex', tree),
    'main.tex',
    'every revision after the rename keeps today\'s name',
  )
})

test('a revision carrying no document at all fails naming what was looked for', async t => {
  const fixture = await projectWithARenamedRoot('renamed-root-empty')
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-renamed-root-empty-'))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [fixture.store, fixture.work, empty]) fs.rmSync(dir, { recursive: true, force: true })
  })

  // An empty snapshot is a real state in this history -- `bregman-duality`
  // has exactly one. It must fail, and the message must say what it tried.
  await assert.rejects(
    () => historicalMainFile('renamed-root-empty', fixture.beforeRename, 'main.tex', empty),
    error => {
      assert.equal(error.code, 'HISTORICAL_DOCUMENT_ABSENT')
      assert.match(error.message, /No document root in renamed-root-empty/)
      assert.ok(error.message.includes('main.tex'), 'the message names today\'s root')
      assert.ok(error.message.includes('old-name.tex'), 'the message names the former root it also tried')
      return true
    },
  )
})

test('a later companion is absent without hiding a renamed historical manuscript', async t => {
  const fixture = await projectWithARenamedRoot('later-companion')
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-later-companion-'))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [fixture.store, fixture.work, tree]) fs.rmSync(dir, { recursive: true, force: true })
  })
  execFileSync('sh', ['-c', `git --git-dir "${path.join(fixture.work, '.git')}" archive ${fixture.beforeRename} | tar x -C "${tree}"`])
  assert.equal(await historicalMainFile(fixture.name, fixture.beforeRename, 'main.tex', tree), 'old-name.tex')
  await assert.rejects(
    historicalMainFile(fixture.name, fixture.beforeRename, 'response.tex', tree),
    { code: 'HISTORICAL_DOCUMENT_ABSENT' },
  )
  // Losing the history itself must not be mistaken for a later-added root.
  await closeProjectStore()
  await assert.rejects(
    historicalMainFile(fixture.name, fixture.beforeRename, 'response.tex', tree),
    error => error.code !== 'HISTORICAL_DOCUMENT_ABSENT' && /earlier names could not be read/.test(error.message),
  )
})

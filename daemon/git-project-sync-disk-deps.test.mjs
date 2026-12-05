import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

// An explicit module selector permits the same assertions against the old
// production module as a counterfactual; it changes no implementation state.
const { createGitProjectSync } = await import(process.env.TLDA_SYNC_TEST_MODULE || './git-project-sync.mjs')
const run = promisify(execFile)
async function project(t, baseFiles = {}, { accepted = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tlda-disk-deps-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceDir = path.join(dir, 'source')
  const remote = path.join(dir, 'remote.git')
  const git = async (...args) => (await run('git', args, { cwd: sourceDir, encoding: 'utf8' })).stdout.trim()
  await run('git', ['init', '--bare', remote])
  await run('git', ['init', '-b', 'main', sourceDir])
  await git('config', 'user.name', 'source control')
  await git('config', 'user.email', 'source@example.test')
  await git('remote', 'add', 'tlda', remote)
  const write = async (file, body) => {
    await mkdir(path.dirname(path.join(sourceDir, file)), { recursive: true })
    await writeFile(path.join(sourceDir, file), body)
  }
  await write('decks/lesson.qmd', '# Lesson\n')
  await write('.gitignore', 'decks/ignored.qmd\n')
  await write('.closure', 'excluded\n')
  for (const [file, body] of Object.entries(baseFiles)) await write(file, body)
  await git('add', '.')
  await git('commit', '-m', 'base')
  if (accepted) {
    // The server accepted a revision whose build tree is this base, as a
    // book item has: its book-owned paths are carried from those inputs.
    const base = await git('rev-parse', 'HEAD')
    const revision = await git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'tlda project revision', '-m', `Tlda-Build-Tree: ${base}`)
    await git('update-ref', 'refs/tlda/fetched/lesson', revision)
  }
  const sync = createGitProjectSync({ sourceDir, project: 'lesson', daemonId: 'control', bindingId: 'control', documentRoots: ['decks/lesson.qmd'], log: { info() {}, warn() {} } })
  await sync.standOnWorkBranch()
  return { dir, sourceDir, git, write, sync }
}

test('ordinary submit captures a new include and its literal reads, leaving scratch and ignored files untracked', async t => {
  const { git, write, sync } = await project(t)
  await write('decks/lesson.qmd', '# Lesson\n{{< include inputs/population.qmd >}}\n{{< include ignored.qmd >}}\n')
  // R runs in decks/, the rendered document's directory, for the included
  // chunk and for the script it sources.
  await write('decks/inputs/population.qmd', '```{r}\nsource("../R/loader.R")\n```\n')
  await write('R/loader.R', 'read.csv("../data/population.csv")\n')
  await write('data/population.csv', 'group,total\nA,12\n')
  await write('decks/ignored.qmd', 'ignored\n')
  await write('notes.qmd', 'unrelated working record\n')
  const result = await sync.editClusterSettled()
  assert.equal(result.status, 'SubmittedToBuildQueue')
  for (const file of ['decks/inputs/population.qmd', 'R/loader.R', 'data/population.csv']) {
    assert.equal(await git('show', `${result.revision}:${file}`), await git('show', `HEAD:${file}`))
  }
  assert.match(await git('status', '--porcelain'), /\?\? notes.qmd/)
  await assert.rejects(git('cat-file', '-e', `${result.revision}:decks/ignored.qmd`))
  await assert.rejects(git('cat-file', '-e', 'HEAD:notes.qmd'))
})

test('creating a previously missing include is watched and recovered without another root edit', async t => {
  const { git, write, sync } = await project(t)
  await write('decks/lesson.qmd', '# Lesson\n{{< include inputs/later.qmd >}}\n')
  await sync.editClusterSettled()
  const watched = await (sync.watchedMembers ? sync.watchedMembers() : sync.members())
  assert.ok(watched.includes('decks/inputs/later.qmd'), 'creation of the missing dependency must be watched')
  await write('decks/inputs/later.qmd', 'later content\n')
  assert.deepEqual(await sync.dirtyTrackedMembers(), ['decks/inputs/later.qmd'])
  const result = await sync.editClusterSettled()
  assert.equal(await git('show', `${result.revision}:decks/inputs/later.qmd`), 'later content')
  assert.equal(await git('status', '--porcelain'), '')
})

test('directory aliases capture contained targets but do not bypass excluded or book-owned paths', async t => {
  const { dir, sourceDir, git, write, sync } = await project(t)
  await write('decks/lesson.qmd', [
    '# Lesson', '{{< include alias/new.qmd >}}', '{{< include hidden/skip.qmd >}}',
    '{{< include library/override.qmd >}}', '{{< include outside/nope.qmd >}}', '',
  ].join('\n'))
  await write('inputs/new.qmd', 'contained\n')
  await write('excluded/skip.qmd', '{{< include must-not-be-captured.qmd >}}\n')
  await write('decks/must-not-be-captured.qmd', 'excluded child\n')
  await write('shared/override.qmd', 'protected\n')
  await mkdir(path.join(dir, 'outside'))
  await writeFile(path.join(dir, 'outside/nope.qmd'), '{{< include must-not-be-captured.qmd >}}\n')
  for (const [link, target] of [['alias', '../inputs'], ['hidden', '../excluded'], ['library', '../shared'], ['outside', path.join(dir, 'outside')]]) {
    await symlink(target, path.join(sourceDir, 'decks', link))
  }
  const result = await sync.editClusterSettled()
  assert.equal(await git('show', `${result.revision}:inputs/new.qmd`), 'contained')
  assert.equal(await git('show', `${result.revision}:decks/alias`), '../inputs')
  for (const file of ['excluded/skip.qmd', 'shared/override.qmd', 'decks/must-not-be-captured.qmd']) {
    await assert.rejects(git('cat-file', '-e', `${result.revision}:${file}`))
    await assert.rejects(git('cat-file', '-e', `HEAD:${file}`))
  }
  await assert.rejects(git('cat-file', '-e', 'HEAD:decks/outside'))
})

for (const filename of ['[x].qmd', ':(glob)**.qmd']) {
  test(`ordinary submit treats referenced ${filename} as a literal filename`, async t => {
    const { git, write, sync } = await project(t)
    await write('decks/lesson.qmd', `# Lesson\n{{< include /${filename} >}}\n`)
    await write(filename, 'Only this file is referenced\n')
    await write('x.qmd', 'unrelated matching filename\n')
    await write('notes.qmd', 'unrelated notes\n')
    const result = await sync.editClusterSettled()
    assert.equal(result.status, 'SubmittedToBuildQueue')
    assert.equal(await git('show', `${result.revision}:${filename}`), 'Only this file is referenced')
    for (const unwanted of ['x.qmd', 'notes.qmd']) {
      await assert.rejects(git('cat-file', '-e', `HEAD:${unwanted}`), `${unwanted} must remain outside branch history`)
      await assert.rejects(git('cat-file', '-e', `${result.revision}:${unwanted}`))
    }
  })
}

for (const directory of ['shared', 'bin', '_extensions']) {
  test(`ordinary submit cannot auto-admit a new protected ${directory} directory symlink`, async t => {
    const { sourceDir, git, write, sync } = await project(t)
    await write('decks/lesson.qmd', `# Lesson\n{{< include /${directory}/new.qmd >}}\n`)
    await write('authored/new.qmd', 'item source\n')
    await symlink('authored', path.join(sourceDir, directory))
    const result = await sync.editClusterSettled()
    assert.equal(result.status, 'SubmittedToBuildQueue')
    await assert.rejects(git('cat-file', '-e', `HEAD:${directory}`), 'the protected link must not be auto-staged')
    await assert.rejects(git('cat-file', '-e', `${result.revision}:${directory}`), 'the protected link must not enter the revision')
  })

  test(`ordinary submit preserves base ${directory} files against an explicitly staged replacement symlink`, async t => {
    const { sourceDir, git, write, sync } = await project(t, { [`${directory}/base.qmd`]: 'book-owned original\n' }, { accepted: true })
    await write('decks/lesson.qmd', `# Lesson\n{{< include /${directory}/new.qmd >}}\n`)
    await write('authored/new.qmd', 'item source\n')
    await rm(path.join(sourceDir, directory), { recursive: true })
    await symlink('authored', path.join(sourceDir, directory))
    await git('add', '--', directory)
    const result = await sync.editClusterSettled()
    assert.equal(result.status, 'SubmittedToBuildQueue')
    assert.equal(await git('show', `${result.revision}:${directory}/base.qmd`), 'book-owned original')
    assert.match(await git('ls-tree', result.revision, '--', directory), /^040000 tree /)
  })
}

/**
 * **A project rename moves the server's state to the new name.**
 *
 * Phase 1 of a rename (S3): the project directory moves (the commit point),
 * its record takes the new name and keeps the old one as a former name, the
 * lifecycle git's per-project refs move in one transaction (the
 * binding-keyed `applied` refs stay), the records that refuse a project
 * mismatch (the lifecycle journal, source transactions' recovery) are
 * rewritten, the source room's checkout binding follows the directory, and
 * retained builds keep their identity under the new name.
 *
 * Before the directory moves nothing has changed; a stop after any step
 * finishes on a re-run in the same end state; any other state is refused.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, resolveProjectName, sourceLifecycleStore } from './project-store.mjs'
import { renameServerProject, SERVER_RENAME_STEPS } from './project-rename.mjs'

const env = { ...process.env, GIT_AUTHOR_NAME: 'F', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'F', GIT_COMMITTER_EMAIL: 'f@example.invalid' }
const git = (gitDir, ...args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', env }).trim()
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const put = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2)) }

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-server-rename-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  createProject({ name: 'other', title: 'Other', documentRoots: ['main.md'] })
  const dir = join(root, 'deck-a')
  const gitDir = (await (await sourceLifecycleStore('deck-a')).gitRepository()).gitDir
  const blob = execFileSync('git', ['--git-dir', gitDir, 'hash-object', '-w', '--stdin'], { input: '# deck\n', encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['--git-dir', gitDir, 'mktree'], { input: `100644 blob ${blob}\tmain.md\n`, encoding: 'utf8' }).trim()
  const one = execFileSync('git', ['--git-dir', gitDir, 'commit-tree', tree, '-m', 'one'], { encoding: 'utf8', env }).trim()
  const two = execFileSync('git', ['--git-dir', gitDir, 'commit-tree', tree, '-p', one, '-m', 'two'], { encoding: 'utf8', env }).trim()
  for (const [kind, sha] of [['source', two], ['built', one], ['mirrored', one]]) git(gitDir, 'update-ref', `refs/tlda/${kind}/deck-a`, sha)
  git(gitDir, 'update-ref', 'refs/tlda/applied/binding-1', two)
  git(gitDir, 'update-ref', 'refs/tlda/source/deck-a-two', one) // a longer name, not this project
  put(join(dir, '.source-lifecycle', 'operations.json'), { version: 1, revisionLifecycle: { [two]: { project: 'deck-a', sourceRevision: two }, [one]: { project: 'deck-a', sourceRevision: one } } })
  put(join(dir, '.source-transactions', 'tx-1', 'recovery.json'), { project: 'deck-a', id: 'tx-1' })
  put(join(dir, '.source-room', 'git-bindings.json'), { 'deck-a': { sourceDir: join(dir, '.source-room', 'working'), bindingId: 'room-binding' } })
  const build = join(root, '.build-artifacts', 'deck-a', 'main', 'main.md', 'b1')
  put(join(build, 'provenance.json'), { project: 'deck-a', root: 'main.md', branch: 'main', buildId: 'b1', sourceRevision: two })
  const item = join(root, '.build-artifacts', 'deck-a', 'tlda_deck-a', 'main.md', 'b2')
  put(join(item, 'provenance.json'), { project: 'deck-a', root: 'main.md', branch: 'tlda/deck-a', buildId: 'b2', sourceRevision: two })
  put(join(root, '.build-artifacts', 'other', 'main', 'main.md', 'b3', 'provenance.json'), { project: 'other', root: 'main.md', branch: 'main', buildId: 'b3', sourceRevision: one })
  return { root, one, two }
}

const state = ({ root }) => {
  const dir = join(root, 'deck-b')
  const gitDir = join(dir, '.source-lifecycle', 'git')
  const walk = at => readdirSync(at, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(at, entry.name)).map(p => `${entry.name}/${p}`) : [entry.name])
  return {
    dirs: readdirSync(root).filter(name => !name.startsWith('.') && !name.endsWith('.sqlite')).sort(),
    record: (({ name, formerNames, title }) => ({ name, formerNames, title }))(json(join(dir, 'project.json'))),
    refs: git(gitDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/tlda/'),
    journal: Object.values(json(join(dir, '.source-lifecycle', 'operations.json')).revisionLifecycle).map(entry => entry.project),
    recovery: json(join(dir, '.source-transactions', 'tx-1', 'recovery.json')).project,
    roomBinding: json(join(dir, '.source-room', 'git-bindings.json')),
    artifacts: walk(join(root, '.build-artifacts')).sort(),
    provenance: walk(join(root, '.build-artifacts')).filter(p => p.endsWith('provenance.json')).sort()
      .map(p => (({ project, branch, buildId }) => ({ project, branch, buildId }))(json(join(root, '.build-artifacts', p)))),
  }
}

test('the directory, record, refs, records, room binding and retained builds move to the new name', async t => {
  const world = await fixture(t)
  const result = await renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'deck-b' })
  assert.deepEqual(result.steps.map(step => step.step), SERVER_RENAME_STEPS)
  const after = state(world)
  assert.deepEqual(after.dirs, ['deck-b', 'other'])
  assert.deepEqual(after.record, { name: 'deck-b', formerNames: ['deck-a'], title: 'Deck' })
  assert.equal(after.refs, [
    `refs/tlda/applied/binding-1 ${world.two}`,
    `refs/tlda/built/deck-b ${world.one}`,
    `refs/tlda/mirrored/deck-b ${world.one}`,
    `refs/tlda/source/deck-a-two ${world.one}`,
    `refs/tlda/source/deck-b ${world.two}`,
  ].join('\n'), 'every per-project ref moved at its sha; applied and a longer name stay')
  assert.deepEqual(after.journal, ['deck-b', 'deck-b'])
  assert.equal(after.recovery, 'deck-b')
  assert.deepEqual(after.roomBinding, { 'deck-a': { sourceDir: join(world.root, 'deck-b', '.source-room', 'working'), bindingId: 'room-binding' } },
    'the room binding follows the directory; its key is renamed with its refs by the daemon rename')
  assert.deepEqual(after.provenance, [
    { project: 'deck-b', branch: 'main', buildId: 'b1' },
    { project: 'deck-b', branch: 'tlda/deck-b', buildId: 'b2' },
    { project: 'other', branch: 'main', buildId: 'b3' },
  ])
  assert.ok(after.artifacts.includes('deck-b/tlda_deck-b/main.md/b2/provenance.json'), 'a book item branch store moves too')
  // The lifecycle store reads the moved journal under the new name.
  const lifecycle = await sourceLifecycleStore('deck-b')
  assert.equal(lifecycle.listRevisionLifecycles('deck-b').length, 2)
  assert.equal(await (await lifecycle.gitRepository()).head('deck-b'), world.two)
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-b', former: true })
})

test('a rename stopped after any step finishes on a re-run, in the same end state', async t => {
  const reference = await fixture(t)
  await renameServerProject({ projectsDir: reference.root, from: 'deck-a', to: 'deck-b' })
  const shape = world => JSON.parse(JSON.stringify(state(world)).replaceAll(world.root, '<root>').replaceAll(world.one, '<one>').replaceAll(world.two, '<two>'))
  const want = shape(reference)
  for (const stopAt of SERVER_RENAME_STEPS) {
    await closeProjectStore()
    const world = await fixture(t)
    await assert.rejects(renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'deck-b',
      afterStep: step => { if (step === stopAt) throw new Error(`stopped after ${step}`) } }), new RegExp(`stopped after ${stopAt}`))
    const rerun = await renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'deck-b' })
    assert.equal(rerun.renamed, true)
    assert.deepEqual(shape(world), want, `end state after a stop at ${stopAt}`)
    const again = await renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'deck-b' })
    assert.ok(again.steps.every(step => ['already', 'none', 'provenance 0'].includes(step.action)), `a third run finds it done after a stop at ${stopAt}: ${JSON.stringify(again.steps)}`)
  }
})

test('a refused rename changes nothing', async t => {
  const world = await fixture(t)
  const tree = () => execFileSync('find', [world.root, '-not', '-name', '*.sqlite*'], { encoding: 'utf8' }).split('\n').sort().join('\n')
  const before = tree()
  await assert.rejects(renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'other' }),
    /deck-a → other refused, nothing changed: deck-a is a project and other exists \(its project.json names "other"\)/)
  await assert.rejects(renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'Deck B' }), /is not a project name/)
  await assert.rejects(renameServerProject({ projectsDir: world.root, from: 'never', to: 'deck-b' }), /never → deck-b refused, nothing changed: never is not a project and deck-b does not exist/)
  assert.equal(tree(), before, 'the refusals above changed nothing')
  // A former name is reserved for its holder.
  put(join(world.root, 'other', 'project.json'), { ...json(join(world.root, 'other', 'project.json')), formerNames: ['old-other'] })
  const reserved = tree()
  await assert.rejects(renameServerProject({ projectsDir: world.root, from: 'deck-a', to: 'old-other' }),
    /refused, nothing changed: "old-other" is a former name of project "other"/)
  assert.equal(tree(), reserved)
  assert.ok(existsSync(join(world.root, 'deck-a', 'project.json')))
})

/**
 * **A project rename moves one checkout's name, and only that checkout's.**
 *
 * Book items share one common `.git`; the name alone keeps their refs apart.
 * Renaming one item moves its work branch, its revision and fetched refs and
 * its binding key to the new name, and leaves its sibling's refs, branch and
 * binding byte-for-byte as they were. The items share one Git configuration
 * and so one `tlda` remote, which names whichever item started last; the
 * rename moves it only when it names the renamed item.
 *
 * A rename stopped after any step finishes when it is run again, and ends in
 * exactly the state an uninterrupted rename reaches. A refused rename changes
 * nothing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { RENAME_STEPS } from './project-name-rename.mjs'
import { credentialFreeGitUrl } from '../shared/git-http-credentials.mjs'

const quiet = { info() {}, warn() {}, error() {} }
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()

// A course repository with two item worktrees, each bound, each with the
// refs a settled, fetched checkout carries.
function fixture(t, { lastStarted = 'beta-item' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-name-rename-')))
  t.after(async () => { await manager.closeAll(); fs.rmSync(root, { recursive: true, force: true }) })
  const course = path.join(root, 'course')
  fs.mkdirSync(course)
  git(course, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(course, 'README.md'), '# course\n')
  git(course, 'add', '-A'); git(course, 'commit', '-q', '-m', 'course')
  const manager = createGitSyncManager({ bindingsFile: path.join(root, 'bindings.json'), daemonId: 'test:test', server: 'http://127.0.0.1:9', log: quiet })
  const items = {}
  for (const name of ['alpha-item', 'beta-item']) {
    const dir = path.join(course, '_projects', name)
    git(course, 'worktree', 'add', '-q', '-b', `tlda/${name}`, dir)
    fs.writeFileSync(path.join(dir, `${name}.qmd`), `# ${name}\n`)
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', `${name} work`)
    const work = git(dir, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(dir, `${name}.qmd`), `# ${name}, settled\n`)
    git(dir, 'commit', '-q', '-am', `${name} settled`)
    git(dir, 'update-ref', `refs/tlda/project/${name}`, git(dir, 'rev-parse', 'HEAD'))
    git(dir, 'update-ref', `refs/tlda/fetched/${name}`, work)
    git(dir, 'config', `branch.tlda/${name}.description`, `${name} work branch`)
    manager.bindSource(name, dir, { documentRoots: [`${name}.qmd`] })
    items[name] = dir
  }
  // One shared configuration: the remote names whichever item started last.
  git(course, 'remote', 'add', 'tlda', manager.projectRemoteUrl(lastStarted))
  return { root, course, manager, items }
}

function snapshot({ course, items, manager }) {
  const bindings = JSON.parse(fs.readFileSync(path.join(path.dirname(course), 'bindings.json'), 'utf8'))
  return {
    refs: git(course, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/tlda', 'refs/tlda'),
    heads: Object.fromEntries(Object.entries(items).map(([name, dir]) => [name, fs.existsSync(dir) ? git(dir, 'symbolic-ref', 'HEAD') : null])),
    remotes: Object.fromEntries(Object.entries(items).map(([name, dir]) => [name, credentialFreeGitUrl(git(dir, 'remote', 'get-url', 'tlda'))])),
    config: git(course, 'config', '--get-regexp', '^branch\\.tlda/'),
    bindings,
    records: manager.bindingRecords().map(({ project, sourceDir, bindingId }) => ({ project, sourceDir, bindingId })),
  }
}

const sibling = snap => ({
  refs: snap.refs.split('\n').filter(line => line.includes('beta-item')),
  head: snap.heads['beta-item'], remote: snap.remotes['beta-item'],
  config: snap.config.split('\n').filter(line => line.includes('beta-item')),
  binding: snap.bindings['beta-item'],
})

test('a rename moves one checkout to the new name and leaves its sibling untouched', async t => {
  const world = fixture(t)
  const before = snapshot(world)
  const result = await world.manager.renameProjectName('alpha-item', 'gamma-item')
  assert.deepEqual(result.steps.map(step => step.step), RENAME_STEPS)
  const after = snapshot(world)
  const shas = prefix => Object.fromEntries(before.refs.split('\n').map(line => line.split(' ')).filter(([ref]) => ref.endsWith('/alpha-item')).map(([ref, sha]) => [ref.replace('alpha-item', prefix), sha]))
  const expected = shas('gamma-item')
  assert.equal(Object.keys(expected).length, 3, 'positive control: the fixture had all three refs under the old name')
  for (const [ref, sha] of Object.entries(expected)) assert.ok(after.refs.includes(`${ref} ${sha}`), `${ref} at the old sha`)
  assert.ok(!after.refs.includes('alpha-item'), 'no ref keeps the old name')
  assert.equal(after.heads['alpha-item'], 'refs/heads/tlda/gamma-item', 'the checkout stands on the new branch')
  assert.match(after.remotes['alpha-item'], /\/git\/beta-item$/, 'the shared remote names the sibling, which started last, and is left for it')
  assert.match(after.config, /branch\.tlda\/gamma-item\.description alpha-item work branch/)
  assert.equal(after.bindings['alpha-item'], undefined)
  assert.equal(after.bindings['gamma-item'].bindingId, before.bindings['alpha-item'].bindingId, 'the binding id is kept')
  assert.equal(after.bindings['gamma-item'].sourceDir, before.bindings['alpha-item'].sourceDir)
  assert.deepEqual(sibling(after), sibling(before), 'the sibling item is untouched')
  assert.equal(git(world.items['alpha-item'], 'status', '--porcelain'), '', 'the working tree is untouched')
})

test('a rename stopped after any step finishes on a re-run, in the same end state', async t => {
  const reference = fixture(t)
  await reference.manager.renameProjectName('alpha-item', 'gamma-item')
  const finished = snapshot(reference)
  // Paths differ between fixtures; compare everything relative to each fixture.
  const relative = (world, snap) => JSON.parse(JSON.stringify(snap).replaceAll(world.root, '<root>'))
  for (const stopAt of RENAME_STEPS) {
    const world = fixture(t)
    await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', {
      afterStep: step => { if (step === stopAt) throw new Error(`stopped after ${step}`) },
    }), new RegExp(`stopped after ${stopAt}`))
    const rerun = await world.manager.renameProjectName('alpha-item', 'gamma-item')
    assert.equal(rerun.renamed, true)
    // Commit shas differ between fixtures (timestamps), so compare shapes.
    const shape = snap => ({ ...relative(world, snap), refs: snap.refs.split('\n').map(line => line.split(' ')[0]) })
    const want = { ...relative(reference, finished), refs: finished.refs.split('\n').map(line => line.split(' ')[0]) }
    for (const key of ['bindings', 'records', 'heads', 'remotes', 'config']) {
      assert.deepEqual(JSON.stringify(shape(snapshot(world))[key]).replaceAll(/"bindingId":"[^"]+"/g, ''), JSON.stringify(want[key]).replaceAll(/"bindingId":"[^"]+"/g, ''), `${key} after a stop at ${stopAt}`)
    }
    assert.deepEqual(shape(snapshot(world)).refs, want.refs, `refs after a stop at ${stopAt}`)
  }
})

test('a refused rename changes nothing', async t => {
  // The new name's refs already exist at other shas.
  const world = fixture(t)
  const dir = world.items['alpha-item']
  git(dir, 'update-ref', 'refs/tlda/project/gamma-item', git(dir, 'rev-parse', 'HEAD~1'))
  const before = snapshot(world)
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item'), /refused, nothing changed: refs\/tlda\/project\/gamma-item already exists/)
  assert.deepEqual(snapshot(world), before)
  // The new name is another item's: its refs are refused first, and with
  // them out of the way, its binding.
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'beta-item'), /refused, nothing changed: refs\/heads\/tlda\/beta-item already exists/)
  assert.deepEqual(snapshot(world), before)
  const bindingOnly = fixture(t)
  const boundBefore = snapshot(bindingOnly)
  const elsewhere = path.join(bindingOnly.root, 'elsewhere')
  fs.mkdirSync(elsewhere); git(elsewhere, 'init', '-q', '-b', 'main')
  bindingOnly.manager.bindSource('delta-item', elsewhere, { documentRoots: ['delta-item.qmd'] })
  const withDelta = snapshot(bindingOnly)
  await assert.rejects(bindingOnly.manager.renameProjectName('alpha-item', 'delta-item'), /refused, nothing changed: "delta-item" is already bound/)
  assert.deepEqual(snapshot(bindingOnly), withDelta)
  assert.notDeepEqual(withDelta.bindings, boundBefore.bindings, 'positive control: the second binding was added')
  assert.deepEqual(snapshot(world), before)
  // Not a project name.
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'Gamma Item'), /is not a project name/)
  assert.deepEqual(snapshot(world), before)
})

test('a remote that names the old project is moved to the new one', async t => {
  // The remote names the renamed item when it started last (and always, in a
  // checkout with its own configuration).
  const world = fixture(t, { lastStarted: 'alpha-item' })
  const result = await world.manager.renameProjectName('alpha-item', 'gamma-item')
  assert.equal(result.steps.find(step => step.step === 'set-remote').action, 'set')
  assert.match(snapshot(world).remotes['alpha-item'], /\/git\/gamma-item$/)
  const again = await world.manager.renameProjectName('alpha-item', 'gamma-item')
  assert.deepEqual(again.steps.map(step => step.action), ['already', 'already', 'already', 'already', 'already'], 'a second run finds everything done')
})

test('an old ref that moves during the rename is kept, and the re-run refuses', async t => {
  // Something advanced the old revision ref after the new one was made from it.
  const world = fixture(t)
  const dir = world.items['alpha-item']
  const moved = git(dir, 'rev-parse', 'HEAD~1')
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item', {
    afterStep: step => { if (step === 'rekey-binding') git(dir, 'update-ref', 'refs/tlda/project/alpha-item', moved) },
  }), /stopped before deleting refs\/tlda\/project\/alpha-item: it is at [0-9a-f]{40} and refs\/tlda\/project\/gamma-item at [0-9a-f]{40}; it moved during the rename/)
  assert.equal(git(dir, 'rev-parse', 'refs/tlda/project/alpha-item'), moved, 'the moved ref is kept')
  const before = snapshot(world)
  await assert.rejects(world.manager.renameProjectName('alpha-item', 'gamma-item'), /refused, nothing changed: refs\/tlda\/project\/gamma-item already exists/)
  assert.deepEqual(snapshot(world), before)
})

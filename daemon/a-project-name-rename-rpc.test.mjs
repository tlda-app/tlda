/**
 * **The daemon's rename RPC moves a running checkout to the new name.**
 *
 * `project-source-rename-name {project, newName, expectedSourceDir, bindingId}`
 * is phase 2 of a project rename. It refuses when the binding is not the one
 * the server expects or the checkout is busy, changing nothing. Otherwise it
 * stops the source runtime, renames the checkout's refs, branch and binding,
 * moves a course item's `_projects/<old>` directory to `_projects/<new>`,
 * registers the binding with the server and starts the runtime again. A
 * request stopped partway finishes when the server sends it again, and a
 * failure after the rename says what was done.
 *
 * The handler is the daemon's own source, evaluated with the real git sync
 * manager; only the server-facing call is stubbed.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parse } from 'espree'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { courseItemLinkRefusal } from '../shared/course-book-spec.mjs'

const execFile = promisify(callbackExecFile)
const sourceRoot = path.resolve(import.meta.dirname, '..')
const daemonSource = fs.readFileSync(path.join(sourceRoot, 'bin/fleet-daemon.mjs'), 'utf8')
const declaration = parse(daemonSource, { ecmaVersion: 'latest', sourceType: 'module', range: true }).body
  .find(node => node.type === 'FunctionDeclaration' && node.id.name === 'rpcRenameProjectName')
const handlerSource = daemonSource.slice(...declaration.range)
const quiet = { info() {}, warn() {}, error() {} }
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim()

// A course (`_quarto.yml` and `_projects/`) with two item worktrees, both bound
// and running.
async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-name-rename-rpc-')))
  const course = path.join(root, 'course')
  fs.mkdirSync(course)
  git(course, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(course, '_quarto.yml'), 'project:\n  type: book\n')
  git(course, 'add', '-A'); git(course, 'commit', '-q', '-m', 'course')
  const remote = path.join(root, 'remote.git')
  git(root, 'init', '-q', '--bare', remote)
  let beforeCommand = null
  const manager = createGitSyncManager({ bindingsFile: path.join(root, 'bindings.json'), daemonId: 'test:test', server: 'http://unused.example.test',
    remoteUrlFor: () => remote, automaticEdits: false, watch: () => ({ close() {} }),
    execFile: async (file, args, options) => { await beforeCommand?.(file, args, options); return execFile(file, args, { ...options, env: { ...env, ...options?.env } }) },
    log: quiet })
  t.after(async () => { await manager.closeAll(); fs.rmSync(root, { recursive: true, force: true }) })
  const items = {}
  for (const name of ['alpha-item', 'beta-item']) {
    const dir = path.join(course, '_projects', name)
    git(course, 'worktree', 'add', '-q', '-b', `tlda/${name}`, dir)
    fs.writeFileSync(path.join(dir, `${name}.qmd`), `# ${name}\n`)
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', `${name} work`)
    manager.bindSource(name, dir, { documentRoots: [`${name}.qmd`] })
    items[name] = dir
  }
  await manager.sync(Object.keys(items).map(name => ({ name, mainFile: `${name}.qmd` })), { prepareOnly: true })
  const sent = []
  let reply = { ok: true }
  const rename = new Function('sourceSync', 'sendMsgWithReply', 'path', 'prepareProjectAgentDirectoryMove', 'ACTIVE_ENV', 'mintStore', 'permissionLedger', 'PROJECT_WORLDS_FILE', `
    ${handlerSource}
    return rpcRenameProjectName;
  `)(manager, async message => { sent.push(message); if (reply instanceof Error) throw reply; return reply }, path, () => () => null, 'test', null, null, null)
  const bindingId = name => manager.bindingRecords().find(item => item.project === name).bindingId
  return {
    root, course, manager, items, sent, rename, bindingId,
    replyWith: value => { reply = value },
    beforeCommand: callback => { beforeCommand = callback },
  }
}

const state = world => ({
  refs: git(world.course, 'for-each-ref', '--format=%(refname) %(objectname)'),
  worktrees: git(world.course, 'worktree', 'list', '--porcelain'),
  bindings: fs.readFileSync(path.join(world.root, 'bindings.json'), 'utf8'),
  watched: world.manager.watchedProjects().sort((a, b) => a.project.localeCompare(b.project)),
  dirs: fs.readdirSync(path.join(world.course, '_projects')).sort(),
})

test('a course item is renamed with its directory, registered, and watched again under the new name', async t => {
  const world = await fixture(t)
  const dir = world.items['alpha-item']
  const id = world.bindingId('alpha-item')
  assert.deepEqual(world.manager.watchedProjects().map(item => item.project).sort(), ['alpha-item', 'beta-item'], 'positive control: both items were running')
  const result = await world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: id })
  const moved = path.join(world.course, '_projects', 'gamma-item')
  assert.equal(result.sourceDir, moved)
  assert.equal(fs.existsSync(dir), false, 'the old directory is gone')
  assert.equal(git(moved, 'symbolic-ref', 'HEAD'), 'refs/heads/tlda/gamma-item')
  assert.equal(world.bindingId('gamma-item'), id, 'the binding id is kept')
  assert.deepEqual(world.manager.watchedProjects().sort((a, b) => a.project.localeCompare(b.project)),
    [{ project: 'beta-item', sourceDir: world.items['beta-item'] }, { project: 'gamma-item', sourceDir: moved }])
  const registered = world.sent.at(-1)
  assert.equal(registered.type, 'source-bindings-set')
  assert.deepEqual(registered.source_bindings.map(item => [item.project, item.sourceDir]).sort(),
    [['beta-item', world.items['beta-item']], ['gamma-item', moved]], 'the server is told the new binding')
  assert.equal(courseItemLinkRefusal({ project: 'gamma-item', sourceDir: moved }), null, 'the item sits where a course item named gamma-item belongs')
  assert.equal(git(moved, 'ls-files', '*.qmd'), 'gamma-item.qmd', 'a course item\'s file carries its new name (D5)')
  assert.equal(git(moved, 'status', '--porcelain'), '', 'the working tree is clean')
})

test('a guard that does not match the binding refuses, changing nothing', async t => {
  const world = await fixture(t)
  const dir = world.items['alpha-item']
  const before = state(world)
  await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: 'not-the-binding' }),
    /refused, nothing changed: expected binding not-the-binding at .*alpha-item; this machine has alpha-item → .*alpha-item \(binding /)
  await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: world.items['beta-item'], bindingId: world.bindingId('alpha-item') }),
    /refused, nothing changed/)
  await assert.rejects(world.rename({ project: 'delta-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: world.bindingId('alpha-item') }),
    /refused, nothing changed: .*no binding for delta-item or gamma-item/)
  assert.deepEqual(state(world), before)
  assert.equal(world.sent.length, 0, 'nothing was registered')
})

test('a merge in progress refuses, changing nothing, and the item keeps running', async t => {
  const world = await fixture(t)
  const dir = world.items['alpha-item']
  const gitDir = git(dir, 'rev-parse', '--absolute-git-dir')
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${git(dir, 'rev-parse', 'HEAD')}\n`)
  const before = state(world)
  // A runtime start asks Git for the common directory; a refusal that
  // stopped and restarted the runtime would ask again.
  const starts = []
  world.beforeCommand((_file, args, options) => { if (options?.cwd === dir && args.includes('--git-common-dir')) starts.push(args) })
  await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: world.bindingId('alpha-item') }),
    /refused, nothing changed: a merge is in progress in .*alpha-item \(MERGE_HEAD [0-9a-f]{40}\)/)
  world.beforeCommand(null)
  assert.deepEqual(state(world), before, 'refs, directories and bindings unchanged, and both items still watched')
  assert.deepEqual(starts, [], 'the runtime was not stopped and restarted')
})

test('a source operation in flight refuses, changing nothing', async t => {
  const world = await fixture(t)
  const dir = world.items['alpha-item']
  let entered, release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  world.beforeCommand(async (_file, args) => { if (args.includes('show')) { entered(); await gate } })
  const read = world.manager.remoteOperation('alpha-item', 'read-file', { revision: 'HEAD', file: 'alpha-item.qmd' })
  await started
  try {
    const before = state(world)
    await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: world.bindingId('alpha-item') }),
      /alpha-item → gamma-item refused, nothing changed: alpha-item is busy \(a source operation is running\)/)
    assert.deepEqual(state(world), before)
  } finally { release(); world.beforeCommand(null); await read }
})

test('a rename stopped before the directory moved finishes when the server sends it again', async t => {
  const world = await fixture(t)
  const dir = world.items['alpha-item']
  const id = world.bindingId('alpha-item')
  const moved = path.join(world.course, '_projects', 'gamma-item')
  fs.mkdirSync(moved)
  fs.writeFileSync(path.join(moved, 'in-the-way.txt'), 'x\n')
  await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: id }),
    /alpha-item → gamma-item: the checkout's refs and binding carry gamma-item, but its directory .*alpha-item was not moved to .*gamma-item: .*destination already exists/)
  assert.equal(git(dir, 'symbolic-ref', 'HEAD'), 'refs/heads/tlda/gamma-item', 'the name rename had finished')
  assert.deepEqual(world.manager.watchedProjects().find(item => item.project === 'gamma-item'), { project: 'gamma-item', sourceDir: dir }, 'it is watched under the new name at the old directory')
  fs.rmSync(moved, { recursive: true })
  const result = await world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: id })
  assert.equal(result.sourceDir, moved)
  assert.deepEqual(result.steps.map(step => step.action), ['already', 'already', 'already', 'already', 'already'])
  // And a third send, after everything is done, finds it done.
  const again = await world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: dir, bindingId: id })
  assert.equal(again.sourceDir, moved)
  assert.equal(again.directory, null)
})

test('a server that does not confirm the binding is reported after the rename, naming what was done', async t => {
  const world = await fixture(t)
  world.replyWith({ ok: false, error: 'registration refused for test' })
  await assert.rejects(world.rename({ project: 'alpha-item', newName: 'gamma-item', expectedSourceDir: world.items['alpha-item'], bindingId: world.bindingId('alpha-item') }),
    /alpha-item → gamma-item: the checkout is renamed and at .*_projects\/gamma-item, but the server did not confirm the binding: the server answered .*registration refused for test/)
})

test('a runtime that cannot restart is reported on its own, after a finished rename', async t => {
  const world = await fixture(t)
  const dir = world.items['beta-item']
  // The manager's rename alone (no directory move); the restart is refused.
  world.beforeCommand((_file, args, options) => {
    if (options?.cwd === dir && args.includes('--git-common-dir')) throw new Error('restart refused for test')
  })
  await assert.rejects(world.manager.renameProjectName('beta-item', 'delta-item'),
    /beta-item → delta-item: the checkout was renamed, but source watching could not restart for delta-item at .*beta-item: restart refused for test/)
  world.beforeCommand(null)
  assert.equal(git(dir, 'symbolic-ref', 'HEAD'), 'refs/heads/tlda/delta-item', 'the rename itself finished')
})

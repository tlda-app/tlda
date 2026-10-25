import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, readFile, utimes, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { recoverGitConfigLock } from './git-config-lock.mjs'

const execFile = promisify(callbackExecFile)
async function scenario(t, { wrongRemote = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'tlda-startup-lock-'))
  const sourceDir = path.join(root, 'checkout'), remote = path.join(root, 'remote.git')
  const git = args => execFile('git', args, { cwd: sourceDir, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', sourceDir])
  await execFile('git', ['init', '--bare', remote])
  await git(['config', 'user.name', 'startup lock check'])
  await git(['config', 'user.email', 'startup@example.test'])
  await writeFile(path.join(sourceDir, 'main.md'), '# Startup check\n')
  await git(['add', 'main.md']); await git(['commit', '-qm', 'source'])
  await git(['checkout', '-b', 'tlda/project'])
  await git(['push', remote, 'HEAD:refs/tlda/source/project'])
  await git(['remote', 'add', 'tlda', wrongRemote ? path.join(root, 'old.git') : remote])
  const warnings = [], errors = [], failures = []
  const log = { info() {}, warn: message => warnings.push(message), error: message => errors.push(message) }
  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'), daemonId: 'startup-check', server: 'http://unused.test',
    remoteUrlFor: () => remote, log,
    watch: () => Object.assign(new EventEmitter(), { close() {} }),
    onWatcherStartFailed: failure => failures.push(failure),
  })
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  manager.bindSource('project', sourceDir, { documentRoots: ['main.md'] })
  const lock = path.join(sourceDir, '.git', 'config.lock')
  await writeFile(lock, 'abandoned or active Git configuration bytes')
  const stale = async () => {
    const time = new Date(Date.now() - 10 * 60_000)
    await utimes(lock, time, time)
  }
  return { manager, sourceDir, lock, stale, warnings, errors, failures, log }
}

test('a stale Git config lock is recovered during normal startup and the watcher registers', async t => {
  const s = await scenario(t); await s.stale()
  await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
  assert.deepEqual(s.manager.watchedProjects(), [{ project: 'project', sourceDir: s.sourceDir }])
  await assert.rejects(readFile(s.lock), { code: 'ENOENT' })
  assert.ok(s.warnings.some(message => message.includes(s.lock) && /age \d+ seconds/.test(message)))
  assert.equal(s.failures.length, 0)
})

test('an unchanged remote permits startup without rewriting or removing a fresh lock', async t => {
  const s = await scenario(t)
  const before = await readFile(s.lock, 'utf8')
  await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
  assert.equal(s.manager.watchedProjects().length, 1)
  assert.equal(await readFile(s.lock, 'utf8'), before)
})

test('a failed watcher registration reports the actual project and Git lock reason', async t => {
  const s = await scenario(t, { wrongRemote: true })
  await assert.rejects(s.manager.sync([{ name: 'project', mainFile: 'main.md' }]), /project:.*config/s)
  assert.equal(s.manager.watchedProjects().length, 0)
  assert.equal(s.failures.length, 1)
  assert.equal(s.failures[0].project, 'project')
  assert.equal(s.failures[0].sourceDir, s.sourceDir)
  assert.match(s.failures[0].reason, /source watcher initialization failed.*could not lock config file/s)
  assert.ok(Number.isFinite(Date.parse(s.failures[0].observedAt)))
  assert.ok(s.errors.some(message => message === s.failures[0].reason))
  assert.ok(await readFile(s.lock), 'fresh lock is preserved')
})

for (const state of ['active', 'unknown', 'changed']) {
  test(`an aged lock is preserved when its owner is ${state}`, async t => {
    const s = await scenario(t); await s.stale()
    const before = await readFile(s.lock, 'utf8')
    await recoverGitConfigLock({ sourceDir: s.sourceDir, execFile, log: s.log,
      hasLiveGit: async () => {
        if (state === 'changed') { const time = new Date(); await utimes(s.lock, time, time); return false }
        return state === 'active' ? true : null
      },
    })
    assert.equal(await readFile(s.lock, 'utf8'), before)
    assert.equal(s.warnings.length, 0)
  })
}

test('the actual daemon factory sends a project-specific owner warning for failed registration', async () => {
  const source = await readFile(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let construction
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'createGitSyncManager') construction = node
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(construction)
  const sent = []
  const context = vm.createContext({ SOURCE_BINDINGS_FILE: 'bindings', MACHINE_ID: 'test', ACTIVE_ENV: 'testing',
    SERVER: 'server', TOKEN: null, log: {}, daemonGitExecutor: { execFile() {} },
    createGitSyncManager: options => options, createGitProjectSync() {}, sendMsg: frame => sent.push(frame) })
  const options = vm.runInContext(`(${construction.getText(ast)})`, context)
  options.onWatcherStartFailed({ project: 'project', sourceDir: '/example/source', reason: 'config.lock is held', observedAt: '2026-01-01T00:00:00Z' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'daemon-warning')
  assert.equal(sent[0].project, 'project')
  assert.equal(sent[0].message, 'config.lock is held')
  assert.equal(sent[0].observedAt, '2026-01-01T00:00:00Z')
  assert.equal(sent[0].severity, undefined, 'use the existing owner warning, without adding a persistent document error badge')
})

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

const execFile = promisify(callbackExecFile)
async function scenario(t, { wrongRemote = false, failConfig = false, withLock = true, failWatch = false, failReport = false } = {}) {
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
    execFile: (command, args, options) => {
      if (failConfig && command === 'git' && args[0] === 'remote' && args[1] === 'set-url') {
        throw new Error('configuration write denied')
      }
      return execFile(command, args, options)
    },
    watch: () => {
      if (failWatch) throw new Error('watch registration denied')
      return Object.assign(new EventEmitter(), { close() {} })
    },
    onSourceStartupWarning: failure => {
      failures.push(failure)
      if (failReport) throw new Error('warning transport unavailable')
    },
  })
  t.after(async () => { await manager.closeAll(); await rm(root, { recursive: true, force: true }) })
  manager.bindSource('project', sourceDir, { documentRoots: ['main.md'] })
  const lock = path.join(sourceDir, '.git', 'config.lock')
  if (withLock) await writeFile(lock, 'abandoned or active Git configuration bytes')
  const stale = async () => {
    const time = new Date(Date.now() - 10 * 60_000)
    await utimes(lock, time, time)
  }
  return { manager, sourceDir, lock, stale, warnings, errors, failures, log }
}

test('an unchanged remote permits startup without rewriting or removing a fresh lock', async t => {
  const s = await scenario(t)
  const before = await readFile(s.lock, 'utf8')
  await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
  assert.equal(s.manager.watchedProjects().length, 1)
  assert.equal(await readFile(s.lock, 'utf8'), before)
  assert.equal(s.failures.length, 0)
})

for (const age of ['stale', 'fresh']) {
  test(`a ${age} config lock remains intact while the watcher registers and reports the failed write`, async t => {
    const s = await scenario(t, { wrongRemote: true })
    if (age === 'stale') await s.stale()
    const before = await readFile(s.lock, 'utf8')
    await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
    assert.deepEqual(s.manager.watchedProjects(), [{ project: 'project', sourceDir: s.sourceDir }])
    assert.equal(await readFile(s.lock, 'utf8'), before)
    assert.equal(s.failures.length, 1)
    const warning = s.failures[0]
    assert.equal(warning.project, 'project')
    assert.equal(warning.sourceDir, s.sourceDir)
    assert.match(warning.reason, /Git configuration failed.*could not lock config file/s)
    assert.ok(warning.reason.includes(s.lock))
    assert.match(warning.reason, /age \d+ seconds/)
    if (age === 'stale') assert.match(warning.reason, /age 60\d seconds/)
    assert.ok(Number.isFinite(Date.parse(warning.observedAt)))
    assert.ok(s.errors.includes(warning.reason))
  })
}

test('a configuration failure without a lock still registers the watcher and reports absence', async t => {
  const s = await scenario(t, { wrongRemote: true, failConfig: true, withLock: false })
  await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
  assert.equal(s.manager.watchedProjects().length, 1)
  assert.match(s.failures[0].reason, /configuration write denied.*config lock.*absent at observation/s)
})

test('a warning transport failure cannot stop watcher registration after a configuration failure', async t => {
  const s = await scenario(t, { wrongRemote: true, failReport: true })
  await s.manager.sync([{ name: 'project', mainFile: 'main.md' }])
  assert.equal(s.manager.watchedProjects().length, 1)
  assert.ok(s.errors.some(message => message.includes('warning transport unavailable')))
  assert.ok(await readFile(s.lock))
})

test('an actual watcher registration failure reports its project and cause', async t => {
  const s = await scenario(t, { failWatch: true })
  await assert.rejects(s.manager.sync([{ name: 'project', mainFile: 'main.md' }]), /watch registration denied/)
  assert.equal(s.manager.watchedProjects().length, 0)
  assert.equal(s.failures.length, 1)
  assert.match(s.failures[0].reason, /Project project.*watcher initialization failed: watch registration denied/)
})

test('the actual daemon factory sends project-specific source startup warnings', async () => {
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
  options.onSourceStartupWarning({ project: 'project', sourceDir: '/example/source', reason: 'config.lock is held', observedAt: '2026-01-01T00:00:00Z' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'daemon-warning')
  assert.equal(sent[0].project, 'project')
  assert.equal(sent[0].warning, 'source-startup-warning')
  assert.equal(sent[0].message, 'config.lock is held')
  assert.equal(sent[0].observedAt, '2026-01-01T00:00:00Z')
  assert.equal(sent[0].severity, undefined, 'use the existing owner warning, without adding a persistent document error badge')
})

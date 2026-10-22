import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'

const source = readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('fleet-daemon.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
let construction
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'createGitSyncManager') construction = node
  ts.forEachChild(node, visit)
}
visit(ast)
assert.ok(construction)
const shutdown = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'shutdown')
assert.ok(shutdown)

test('actual daemon construction wires ordinary Git to the worker without setting runGit', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tlda-git-wiring-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test finished'))
  const calls = []
  const observed = (...args) => { calls.push(args); return executor.execFile(...args) }
  const context = vm.createContext({
    SOURCE_BINDINGS_FILE: 'bindings', MACHINE_ID: 'test', ACTIVE_ENV: 'testing', SERVER: 'server', TOKEN: null, log: {},
    daemonGitExecutor: { execFile: observed }, createGitSyncManager: options => options,
    createGitProjectSync: options => {
      assert.equal(options.runGit, undefined, 'production does not select the test push branch')
      assert.equal(options.execFileImpl, observed)
      return createGitProjectSync(options)
    },
  })
  const options = vm.runInContext(`(${construction.getText(ast)})`, context)
  assert.equal(options.execFile, observed)
  await options.execFile('git', ['init', '-b', 'main'], { cwd: directory })
  const sync = options.createProjectSync({ sourceDir: directory, project: 'project', daemonId: 'daemon', bindingId: 'binding' })
  assert.deepEqual(await sync.members(), [])
  assert.ok(calls.length > 1, 'actual project Git calls reached the worker seam')
  const ordinary = calls.find(([, args]) => args[0] === 'rev-parse')
  assert.equal(ordinary[2].timeout, 120000)
  assert.equal(ordinary[2].maxBuffer, 64 * 1024 * 1024)
  assert.equal(ordinary[2].encoding, 'utf8')
  assert.equal(ordinary[2].cwd, directory)

  // Exercise the copied Git index/env and immutable proposal through the same
  // factory, rather than proving only that read-only commands can be delegated.
  const git = args => observed('git', args, { cwd: directory, encoding: 'utf8' })
  const remote = path.join(directory, 'remote.git')
  await git(['config', 'user.name', 'executor control'])
  await git(['config', 'user.email', 'executor@example.test'])
  await writeFile(path.join(directory, 'main.md'), '# Document\n\nBefore.\n')
  await writeFile(path.join(directory, 'notes.txt'), 'Unrelated tracked bytes.\n')
  await git(['add', 'main.md', 'notes.txt'])
  await git(['commit', '-qm', 'base'])
  await git(['init', '--bare', remote])
  const edit = options.createProjectSync({ sourceDir: directory, project: 'document', daemonId: 'daemon', bindingId: 'document', remote, documentRoots: ['main.md'] })
  await edit.standOnWorkBranch()
  await writeFile(path.join(directory, 'main.md'), '# Document\n\nAfter.\n')
  const proposed = await edit.editClusterSettled()
  assert.equal(proposed.ok, true)
  assert.equal((await git(['--git-dir', remote, 'show', `${proposed.revision}:main.md`])).stdout, '# Document\n\nAfter.\n')
  assert.equal((await git(['show', 'HEAD:notes.txt'])).stdout, 'Unrelated tracked bytes.\n')
  assert.equal((await git(['status', '--porcelain', '--untracked-files=no'])).stdout, '')
  assert.ok(calls.some(([, , opts]) => opts.env?.GIT_INDEX_FILE), 'the actual settle uses its copied index in the worker')
  // Proposal submission leaves the shared head unchanged; admission advances it.
  await git(['--git-dir', remote, 'update-ref', 'refs/tlda/source/document', proposed.revision])
  await edit.headChanged(proposed.revision)
  assert.equal((await git(['rev-parse', 'refs/tlda/fetched/document'])).stdout.trim(), proposed.revision)
})

test('actual shutdown closes the executor before stopping source watchers and exiting, without a drain claim', () => {
  const events = []
  const context = vm.createContext({
    log: { info() {} }, daemonGitExecutor: { close: reason => { events.push(`executor:${reason}`); return Promise.resolve() } },
    jsonlIngestor: { shutdown: () => events.push('ingester') }, editOperationStore: { close: () => events.push('store') },
    teardownWatchers: () => events.push('watchers'), unlinkPidfileIfOwnPid: () => events.push('pidfile'), PID_FILE: 'pidfile',
    _rws: { close: () => events.push('socket') }, process: { pid: 123, exit: code => events.push(`exit:${code}`) },
  })
  const run = vm.runInContext(`(${shutdown.getText(ast)})`, context)
  assert.equal(run('SIGTERM'), undefined)
  assert.deepEqual(events, ['executor:SIGTERM', 'ingester', 'store', 'watchers', 'pidfile', 'socket', 'exit:0'])
})

test('the separate execFile seam retains current redaction and the explicit runGit override', async () => {
  const failure = Object.assign(new Error('Command failed: git https://user:test-secret@example.test/repo'), {
    code: 128, signal: null, killed: false, cmd: 'git https://user:test-secret@example.test/repo', stdout: 'output', stderr: 'detail',
  })
  const options = { sourceDir: tmpdir(), project: 'project', daemonId: 'daemon', bindingId: 'binding', log: { warn() {} } }
  const sync = createGitProjectSync({ ...options, execFileImpl: async () => { throw failure } })
  await assert.rejects(sync.recover(), error => {
    assert.equal(error, failure)
    assert.equal(error.code, 128)
    assert.equal(error.stdout, 'output')
    assert.equal(error.stderr, 'detail')
    for (const field of ['message', 'stack', 'cmd']) {
      assert.ok(!error[field].includes('test-secret'))
      assert.ok(error[field].includes('user:***@'))
    }
    return true
  })
  let overrides = 0
  const explicit = createGitProjectSync({
    ...options,
    execFileImpl: () => assert.fail('runGit override must retain its explicit test path'),
    runGit: async () => { overrides++; return { stdout: '', stderr: '' } },
  })
  assert.deepEqual(await explicit.members(), [])
  assert.ok(overrides > 0)
})

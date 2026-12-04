import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createStagedIndexWatcher } from './staged-index-watcher.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8', timeout: 10000 })).stdout.trim()
async function until(check) {
  const end = Date.now() + 10000
  while (!await check()) {
    if (Date.now() >= end) throw new Error('expected staged-index effect did not arrive')
    await delay(20)
  }
}

function injected(t, hasStagedChanges) {
  let change
  const native = Object.assign(new EventEmitter(), { close() {} })
  const notes = [], errors = []
  const watcher = createStagedIndexWatcher({
    indexPath: '/repository/.git/worktrees/item/index', quietMs: 1, hasStagedChanges,
    onStaged: () => notes.push('staged'),
    watch(directory, callback) { assert.equal(directory, '/repository/.git/worktrees/item'); change = callback; return native },
  })
  watcher.on('error', error => errors.push(error))
  t.after(() => watcher.close())
  return { change: file => change('rename', file), notes, errors, watcher }
}

test('index replacements coalesce and lock or other-file events are ignored', async t => {
  let checks = 0
  const f = injected(t, async () => { checks++; return true })
  f.change('index.lock'); f.change('HEAD')
  await delay(20)
  assert.equal(checks, 0)
  for (let i = 0; i < 20; i++) f.change('index')
  await until(() => f.notes.length === 1)
  assert.equal(checks, 1)
  f.change(null)
  await until(() => f.notes.length === 2)
})

test('a clean index never opens another source cluster', async t => {
  let checks = 0
  const f = injected(t, async () => { checks++; return false })
  f.change('index')
  await until(() => checks === 1)
  assert.deepEqual(f.notes, [])
})

test('a failed staged read is reported instead of called clean', async t => {
  const failure = new Error('index unreadable')
  const f = injected(t, async () => { throw failure })
  f.change('index')
  await until(() => f.errors.length === 1)
  assert.equal(f.errors[0], failure)
  assert.deepEqual(f.notes, [])
})

for (const fails of [false, true]) {
  test(`close fences an in-flight ${fails ? 'failed' : 'staged'} check`, async t => {
    let finish, entered = false
    const blocked = new Promise(resolve => { finish = resolve })
    const f = injected(t, async () => { entered = true; await blocked; if (fails) throw new Error('late failure'); return true })
    f.change('index')
    await until(() => entered)
    f.watcher.close()
    finish()
    await delay(20)
    assert.deepEqual(f.notes, [])
    assert.deepEqual(f.errors, [])
  })
}

test('an index replacement arriving during a check is checked afterwards', async t => {
  let finish, checks = 0
  const blocked = new Promise(resolve => { finish = resolve })
  const f = injected(t, async () => { if (++checks === 1) await blocked; return checks === 2 })
  f.change('index')
  await until(() => checks === 1)
  for (let i = 0; i < 20; i++) f.change('index')
  finish()
  await until(() => f.notes.length === 1)
  assert.equal(checks, 2)
})

test('an empty revision with object document roots captures its first document', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tlda-object-root-index-'))
  let manager
  t.after(async () => { await manager?.closeAll(); await rm(directory, { recursive: true, force: true }) })
  const checkout = path.join(directory, 'item'), remote = path.join(directory, 'project.git')
  await git(directory, ['init', '--bare', remote])
  await git(directory, ['init', '-b', 'tlda/item', checkout])
  await git(checkout, ['config', 'user.name', 'Index test'])
  await git(checkout, ['config', 'user.email', 'index@example.test'])
  await writeFile(path.join(checkout, 'main.md'), 'First document\n')
  const submissions = [], warnings = []
  manager = createGitSyncManager({
    bindingsFile: path.join(directory, 'bindings.json'), daemonId: 'object-root', server: 'http://unused.test',
    remoteUrlFor: () => remote, onProposalSubmitted: value => submissions.push(value),
    log: { info() {}, warn: value => warnings.push(value), error: value => warnings.push(value) },
  })
  manager.bindSource('item', checkout, { documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  // Since 97b014d31 a settle captures the untracked files its roots reference,
  // and Skip decided on 2026-11-29 that this holds for a checkout with no
  // commits too: the first document is captured at startup, with no `git add`.
  // The object roots must still be read as paths (the crash this test caught
  // said "Received an instance of Object").
  await manager.sync([{ name: 'item', mainFile: 'main.md' }])
  await until(() => submissions.length > 0 || warnings.some(value => value.includes('Received an instance of Object')))
  assert.equal(await git(checkout, ['diff', '--cached', '--name-only']), '', 'nothing was left staged for the person')
  assert.ok(submissions.length > 0, warnings.join('\n'))
  const revision = await git(checkout, ['rev-parse', 'refs/tlda/project/item'])
  assert.equal(await git(checkout, ['show', `${revision}:main.md`]), 'First document')
})

for (const linked of [false, true]) {
  test(`native ${linked ? 'linked worktree' : 'checkout'} captures a staged asset without a root edit or repeat settle`, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'tlda-staged-index-'))
    let manager
    t.after(async () => { await manager?.closeAll(); await rm(directory, { recursive: true, force: true }) })
    const base = path.join(directory, 'base'), remote = path.join(directory, 'project.git')
    await git(directory, ['init', '--bare', remote])
    await git(directory, ['init', '-b', 'main', base])
    await git(base, ['config', 'user.name', 'Index test'])
    await git(base, ['config', 'user.email', 'index@example.test'])
    await writeFile(path.join(base, 'main.md'), '[Data](asset.csv)\n')
    // Ignored: since 97b014d31 a settle captures an untracked file its roots
    // reference, so a referenced asset reaches a revision through the staged
    // index only when git ignores it and the person force-adds it. That is the
    // path this test holds.
    await writeFile(path.join(base, '.gitignore'), 'asset.csv\n')
    await git(base, ['add', 'main.md', '.gitignore'])
    await git(base, ['commit', '-m', 'root naming absent asset'])
    const checkout = linked ? path.join(directory, 'item') : base
    if (linked) await git(base, ['worktree', 'add', '-b', 'tlda/item', checkout, 'main'])
    else await git(base, ['checkout', '-b', 'tlda/item'])
    const indexPath = path.resolve(checkout, await git(checkout, ['rev-parse', '--git-path', 'index']))
    if (linked) assert.ok(path.relative(checkout, indexPath).startsWith('..'), 'control: index really is outside the source root')
    const submissions = [], logs = [], warnings = []
    let indexReadFails = false
    manager = createGitSyncManager({
      bindingsFile: path.join(directory, 'bindings.json'), daemonId: 'index-test', server: 'http://unused.test',
      remoteUrlFor: () => remote,
      execFile: async (command, args, options) => {
        if (indexReadFails && args[0] === 'diff' && args.includes('--cached') && args.includes('--quiet')) {
          throw Object.assign(new Error('index read failed'), { code: 128 })
        }
        return execFile(command, args, options)
      },
      onProposalSubmitted: value => submissions.push(value),
      log: { info: value => logs.push(value), warn: value => warnings.push(value), error: value => warnings.push(value) },
    })
    manager.bindSource('item', checkout, { documentRoots: ['main.md'] })
    await manager.sync([{ name: 'item', mainFile: 'main.md' }])
    await delay(700)
    const initialRevision = await git(checkout, ['rev-parse', 'refs/tlda/project/item'])
    const settlesBefore = logs.filter(line => line.includes('settle via')).length
    await writeFile(path.join(checkout, 'scratch.csv'), 'never,staged\n')
    await writeFile(path.join(checkout, 'asset.csv'), 'sample,value\n1,7\n')
    // The missing include is watched (97b014d31), so creating it settles once
    // on its own; ignored, it is not captured. Wait for that settle to run and
    // go quiet: it takes the person's index lock while it publishes, and a
    // `git add` landing inside it fails on index.lock.
    await until(() => logs.filter(line => line.includes('settle via')).length > settlesBefore)
    await delay(1000)
    assert.equal(await git(checkout, ['rev-parse', 'refs/tlda/project/item']), initialRevision, 'untracked creation does not submit')
    const initialSubmissions = submissions.length
    let assetContent = 'sample,value\n1,7'
    if (!linked) indexReadFails = true
    await git(checkout, ['add', '-f', 'asset.csv'])
    if (!linked) {
      await until(() => warnings.some(value => value.includes('staged source changes cannot be read or watched: index read failed')))
      assert.equal(submissions.length, initialSubmissions, 'a failed index read must not trigger a submit')
      assert.equal(await git(checkout, ['rev-parse', 'refs/tlda/project/item']), initialRevision)
      indexReadFails = false
      assetContent = 'sample,value\n1,11'
      await writeFile(path.join(checkout, 'asset.csv'), assetContent + '\n')
      await git(checkout, ['add', '-f', 'asset.csv'])
    }
    await until(() => submissions.length > initialSubmissions)
    const revision = await git(checkout, ['rev-parse', 'refs/tlda/project/item'])
    assert.equal(await git(checkout, ['show', `${revision}:asset.csv`]), assetContent)
    assert.equal(await git(checkout, ['show', 'HEAD:main.md']), '[Data](asset.csv)', 'root bytes were not edited')
    await assert.rejects(git(checkout, ['cat-file', '-e', 'HEAD:scratch.csv']))
    const settledHead = await git(checkout, ['rev-parse', 'HEAD'])
    await delay(1100)
    assert.equal(await git(checkout, ['rev-parse', 'HEAD']), settledHead, 'daemon index reset cannot repeat the settle')
    // One submission for the staged asset, and the branch stays put. A count of
    // settle attempts is not asserted: since 97b014d31 a write to the watched
    // include also settles on its own, which adds an attempt but no submission.
    assert.equal(submissions.length, initialSubmissions + 1, warnings.join('\n'))
    await writeFile(path.join(checkout, 'main.md'), '[Data](asset.csv)\nordinary member edit\n')
    await until(() => submissions.length > initialSubmissions + 1)
    assert.match(await git(checkout, ['show', 'HEAD:main.md']), /ordinary member edit/)
  })
}

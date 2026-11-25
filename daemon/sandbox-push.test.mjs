import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { sandboxPushUrl, ownsBranch, branchUpdates, chainSandboxHook, installSandboxPush } from './sandbox-push.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)

test('only exact sandbox push destinations receive App authentication', () => {
  for (const url of ['https://github.com/tlda-sandbox/example.git', 'git@github.com:tlda-sandbox/example.git', 'ssh://git@github.com/tlda-sandbox/example']) {
    assert.equal(sandboxPushUrl(url), 'https://github.com/tlda-sandbox/example.git')
  }
  for (const url of ['https://github.com/another-owner/tlda-sandbox.git', 'https://github.com.evil.test/tlda-sandbox/example',
    'https://example.test/tlda-sandbox/example', 'https://github.com/tlda-sandbox/example/extra',
    'https://token@github.com/tlda-sandbox/example', 'http://github.com/tlda-sandbox/example',
    'https://github.com/tlda-sandbox/example?redirect=elsewhere', '/tmp/tlda-sandbox/example']) {
    assert.equal(sandboxPushUrl(url), null, url)
  }
})

test('only changed live branch tips are pushed; tags, project refs and deletions are ignored', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40), zero = '0'.repeat(40)
  const input = `${a} ${b} refs/heads/feature\n${a} ${zero} refs/heads/deleted\n${a} ${a} refs/heads/unchanged\n`
    + `${a} ${b} refs/tags/release\n${a} ${b} refs/tlda/project/example\n${a} ${b} HEAD\n`
  assert.deepEqual(branchUpdates(input), [{ ref: 'refs/heads/feature', commit: b }])
})

test('legacy exact refs and namespace exclusions leave other branches to the new worker', () => {
  assert.equal(ownsBranch('refs/heads/main', ['refs/heads/main']), true)
  assert.equal(ownsBranch('refs/heads/main-extra', ['refs/heads/main']), false)
  assert.equal(ownsBranch('refs/heads/tlda/example', ['refs/heads/tlda/*']), true)
  assert.equal(ownsBranch('refs/heads/feature/example', ['refs/heads/tlda/*']), false)
  assert.equal(ownsBranch('refs/heads/tlda-project/example', ['refs/heads/tlda-project/*']), true)
})

test('chaining preserves executable legacy hook bytes and its transaction stdin, including early exits', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'sandbox-hook-chain-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const legacy = '#!/bin/sh\n# original hook\n[ "$1" = committed ] || exit 7\ncat >"$2"\nexit 9\n'
  const file = path.join(directory, 'reference-transaction')
  const chained = chainSandboxHook(legacy, 'reference-transaction', '/missing/worker.mjs')
  assert.equal(chainSandboxHook(chained, 'reference-transaction', '/missing/worker.mjs'), chained)
  assert.ok(chained.endsWith(legacy.slice(legacy.indexOf('\n') + 1)))
  await fs.writeFile(file, chained, { mode: 0o755 })
  const input = `${'0'.repeat(40)} ${'a'.repeat(40)} refs/heads/example\n`
  const output = path.join(directory, 'input')
  const child = execFileCb(file, ['committed', output], { cwd: directory })
  child.stdin.end(input)
  const exit = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(exit, 9, 'the legacy hook still determines its own exit status')
  assert.equal(await fs.readFile(output, 'utf8'), input)
  const prepared = execFile(file, ['prepared', output], { cwd: directory })
  prepared.child.stdin.end(input)
  await assert.rejects(prepared, { code: 7 })
})

test('installer leaves a repository with a non-sandbox pushurl untouched', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'sandbox-hook-destination-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const git = args => execFile('git', args, { cwd: directory })
  await git(['init', '-q'])
  await git(['remote', 'add', 'example', 'https://github.com/tlda-sandbox/example.git'])
  await git(['remote', 'set-url', '--push', 'example', 'https://github.com/another-owner/example.git'])
  const config = await fs.readFile(path.join(directory, '.git/config'), 'utf8')
  assert.deepEqual(await installSandboxPush(directory), { installed: false })
  assert.equal(await fs.readFile(path.join(directory, '.git/config'), 'utf8'), config)
  await assert.rejects(fs.access(path.join(directory, '.git/hooks/post-commit')))
})

test('daemon repository preparation installs the same hooks before its watcher starts', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sandbox-hook-daemon-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const checkout = path.join(root, 'checkout')
  const remote = path.join(root, 'transport.git')
  await execFile('git', ['init', '-q', checkout])
  await execFile('git', ['init', '-q', '--bare', remote])
  await execFile('git', ['remote', 'add', 'sandbox', 'https://github.com/tlda-sandbox/example.git'], { cwd: checkout })
  const legacyHook = path.join(checkout, '.git/hooks/post-commit')
  await fs.writeFile(legacyHook, '#!/bin/sh\n# existing hook\nexit 0\n')
  await fs.chmod(legacyHook, 0o755)
  let watched = false
  const manager = createGitSyncManager({
    bindingsFile: path.join(root, 'bindings.json'), daemonId: 'sandbox-hook-test', server: 'http://example.invalid',
    remoteUrlFor: () => remote,
    watch() { watched = true; return Object.assign(new EventEmitter(), { close: async () => {} }) },
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => manager.closeAll())
  manager.bindSource('example', checkout, { documentRoots: ['README.md'] })
  const previousUmask = process.umask(0o077)
  try { await manager.sync([{ name: 'example', mainFile: 'README.md' }]) } finally { process.umask(previousUmask) }
  assert.equal(watched, true)
  assert.equal((await fs.stat(legacyHook)).mode & 0o777, 0o755, 'chaining preserves the original hook mode even under a restrictive umask')
  assert.ok((await fs.readFile(legacyHook, 'utf8')).endsWith('# existing hook\nexit 0\n'))
  for (const event of ['post-commit', 'reference-transaction']) {
    assert.match(await fs.readFile(path.join(checkout, '.git/hooks', event), 'utf8'), /# BEGIN tlda sandbox branch push/)
  }
})

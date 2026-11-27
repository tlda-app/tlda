/**
 * **A project rename moves its sandbox branch, and deletes nothing else.**
 *
 * The sandbox push never sends a branch deletion. A project rename is the one
 * deletion it makes: after the local rename, the sandbox worker's `rename`
 * operation pushes `tlda/<new>` and deletes `tlda/<old>` on each sandbox
 * remote. The old branch goes only when its remote tip is already in the new
 * branch, leased on that tip, and not excluded for another pusher; and only
 * once the local rename has finished.
 *
 * The real worker runs against a real bare repository. Only GitHub is
 * replaced: its sandbox URL is rewritten to the bare repository for `push`
 * and `ls-remote`, and the App token request is answered locally.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createGitSyncManager } from './git-sync-manager.mjs'

const execFile = promisify(execFileCb)
const entry = fileURLToPath(new URL('./sandbox-push.mjs', import.meta.url))
const SANDBOX = 'https://github.com/tlda-sandbox/example.git'

const transport = `
import childProcess from 'node:child_process'
import { promisify } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
const original = childProcess.execFile
childProcess.execFile = function(file, args, ...rest) {
  if (file === 'git' && (args.includes('push') || args.includes('ls-remote'))) {
    args = args.map(arg => arg === ${JSON.stringify(SANDBOX)} ? process.env.TEST_BARE_REMOTE : arg)
  }
  return original.call(this, file, args, ...rest)
}
childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) => {
  childProcess.execFile(...args, (error, stdout, stderr) => {
    if (error) reject(Object.assign(error, { stdout, stderr }))
    else resolve({ stdout, stderr })
  })
})
syncBuiltinESMExports()
globalThis.fetch = async url => {
  const route = new URL(url).pathname
  if (route === '/app/installations') return { ok: true, json: async () => [{ id: 1, account: { login: 'tlda-sandbox' } }] }
  if (route === '/app/installations/1/access_tokens') return { ok: true, json: async () => ({ token: 'test-installation-token', permissions: { contents: 'write' } }) }
  throw new Error('Unexpected external request: ' + url)
}
`

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'tlda-sandbox-rename-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'course')
  const bare = path.join(root, 'sandbox.git')
  const git = async (cwd, ...args) => (await execFile('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })).stdout.trim()
  await git(root, 'init', '-q', '--bare', bare)
  await git(root, 'init', '-q', '-b', 'tlda/alpha-item', repo)
  await git(repo, 'config', 'user.name', 'fixture')
  await git(repo, 'config', 'user.email', 'fixture@example.invalid')
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'alpha work')
  await git(repo, 'branch', 'unrelated')
  await git(repo, 'remote', 'add', 'sandbox', SANDBOX)
  // The sandbox already holds the old work branch and an unrelated branch.
  for (const branch of ['tlda/alpha-item', 'unrelated']) await git(repo, 'push', '-q', bare, `refs/heads/${branch}:refs/heads/${branch}`)
  const credentials = path.join(root, 'app')
  await fs.mkdir(credentials)
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.app-id'), '1')
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.pem'), privateKey, { mode: 0o600 })
  const preload = path.join(root, 'transport.mjs')
  await fs.writeFile(preload, transport)
  const env = { ...process.env, TLDA_GITHUB_CREDENTIAL_DIR: credentials, TEST_BARE_REMOTE: bare }
  const worker = async (operation, args, stdin = '') => {
    const command = execFile(process.execPath, ['--import', preload, entry, operation, ...args], { cwd: repo, encoding: 'utf8', timeout: 30000, env })
    command.child.stdin.end(stdin)
    const result = await command
    return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const sandboxBranches = async () => (await git(root, '--git-dir', bare, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')).split('\n').filter(Boolean)
  return { root, repo, bare, git, worker, sandboxBranches, common: path.join(repo, '.git') }
}

// The local rename, as daemon/project-name-rename.mjs leaves it.
async function renameLocally(s) {
  await s.git(s.repo, 'branch', '-m', 'tlda/alpha-item', 'tlda/gamma-item')
  return s.git(s.repo, 'rev-parse', 'HEAD')
}

test('the rename pushes the new branch and deletes the old one on the sandbox', async t => {
  const s = await setup(t)
  const tip = await renameLocally(s)
  const before = await s.sandboxBranches()
  assert.ok(before.includes(`refs/heads/tlda/alpha-item ${tip}`), 'positive control: the sandbox held the old branch')
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.deepEqual(reports.map(report => report.state), ['pushing', 'pushed', 'deleted'])
  assert.deepEqual(await s.sandboxBranches(), [`refs/heads/tlda/gamma-item ${tip}`, before.find(line => line.startsWith('refs/heads/unrelated '))])
})

test('an old branch with work the new branch lacks is kept, and so is everything when the local rename is unfinished', async t => {
  const s = await setup(t)
  // Someone else's commit reached the sandbox's old branch.
  const other = path.join(s.root, 'other')
  await s.git(s.root, 'clone', '-q', '-b', 'tlda/alpha-item', s.bare, other)
  await s.git(other, '-c', 'user.name=o', '-c', 'user.email=o@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'remote-only work')
  await s.git(other, 'push', '-q', 'origin', 'tlda/alpha-item')
  const remoteOnly = await s.git(other, 'rev-parse', 'HEAD')
  const unfinished = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.equal(unfinished[0].state, 'skipped')
  assert.match(unfinished[0].detail, /local rename is not finished: refs\/heads\/tlda\/alpha-item is [0-9a-f]{40} and refs\/heads\/tlda\/gamma-item is absent/)
  await renameLocally(s)
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  const kept = reports.find(report => report.oldRef)
  assert.equal(kept.state, 'failed')
  assert.ok(kept.detail.includes(`Kept: the remote's refs/heads/tlda/alpha-item is at ${remoteOnly}`), kept.detail)
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/tlda/alpha-item ${remoteOnly}`), 'the old branch and its work stay')
})

test('an excluded old branch is left to its owner', async t => {
  const s = await setup(t)
  await s.git(s.repo, 'config', '--add', 'remote.sandbox.tldaSandboxPushExclude', 'refs/heads/tlda/alpha-*')
  const tip = await renameLocally(s)
  const reports = await s.worker('rename', [s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'])
  assert.deepEqual(reports.map(report => report.state), ['legacy-owned'])
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/tlda/alpha-item ${tip}`))
})

test('an ordinary branch deletion is still never pushed', async t => {
  const s = await setup(t)
  const tip = await s.git(s.repo, 'rev-parse', 'unrelated')
  await s.git(s.repo, 'branch', '-D', 'unrelated')
  const reports = await s.worker('push', [s.common], `${tip} ${'0'.repeat(40)} refs/heads/unrelated\n`)
  assert.deepEqual(reports, [])
  assert.ok((await s.sandboxBranches()).includes(`refs/heads/unrelated ${tip}`))
})

test('the daemon starts the sandbox rename after a finished local rename, and only then', async t => {
  const s = await setup(t)
  const launched = []
  const manager = createGitSyncManager({ bindingsFile: path.join(s.root, 'bindings.json'), daemonId: 'test:test', server: 'http://127.0.0.1:9',
    log: { info() {}, warn() {}, error() {} }, followSandboxRename: async (...args) => { launched.push(args); return { launched: true } } })
  t.after(() => manager.closeAll())
  manager.bindSource('alpha-item', s.repo, { documentRoots: ['main.md'] })
  await assert.rejects(manager.renameProjectName('alpha-item', 'Not A Name'), /is not a project name/)
  assert.deepEqual(launched, [], 'a refused rename starts nothing')
  const result = await manager.renameProjectName('alpha-item', 'gamma-item')
  assert.deepEqual(launched, [[s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item']])
  assert.deepEqual(result.sandbox, { launched: true })
})

test('the launcher starts the worker detached on the common Git directory, and only with a sandbox remote', async t => {
  const { launchSandboxRename } = await import('./sandbox-push.mjs')
  const s = await setup(t)
  const spawned = []
  const spawnImpl = (file, args, options) => { spawned.push({ file, args, detached: options.detached }); return { unref() {} } }
  const result = await launchSandboxRename(s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item', { spawnImpl })
  assert.equal(result.launched, true)
  assert.deepEqual(spawned, [{ file: process.execPath, args: [entry, 'rename', s.common, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item'], detached: true }])
  await s.git(s.repo, 'remote', 'remove', 'sandbox')
  assert.deepEqual(await launchSandboxRename(s.repo, 'refs/heads/tlda/alpha-item', 'refs/heads/tlda/gamma-item', { spawnImpl }), { launched: false })
  assert.equal(spawned.length, 1)
})

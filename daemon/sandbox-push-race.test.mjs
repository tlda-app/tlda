import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPairSync } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFile = promisify(execFileCb)
const entry = process.env.TLDA_SANDBOX_PUSH_TEST_ENTRY || fileURLToPath(new URL('./sandbox-push.mjs', import.meta.url))

// Only the external services are stubbed. The real worker, Git configuration,
// local branch history, ref resolution and file lock run unchanged. An entry
// override runs these same contracts against canonical main as a red control.
const transport = `
import childProcess from 'node:child_process'
import { promisify } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
const original = childProcess.execFile
childProcess.execFile = function(file, args, options, callback) {
  if (file === 'git' && args.includes('push')) {
    queueMicrotask(() => {
      if (process.env.TEST_PUSH_REJECT === 'yes') callback(Object.assign(new Error('remote rejected'), { code: 1 }), '[remote rejected]', 'cannot lock ref: reference already exists')
      else callback(null, 'push accepted', '')
    })
    return {}
  }
  if (file === 'git' && args.includes('ls-remote')) {
    queueMicrotask(() => callback(null, process.env.TEST_REMOTE_TIP + '\\trefs/heads/feature\\n', ''))
    return {}
  }
  return original(file, args, options, callback)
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
  const root = await fs.mkdtemp(path.join(tmpdir(), 'sandbox-push-race-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const git = async args => (await execFile('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })).stdout.trim()
  await git(['init', '-q', '-b', 'feature'])
  await git(['config', 'user.name', 'hook test'])
  await git(['config', 'user.email', 'hook-test@example.invalid'])
  await git(['commit', '--allow-empty', '-m', 'base'])
  const base = await git(['rev-parse', 'HEAD'])
  await git(['commit', '--allow-empty', '-m', 'new tip'])
  const tip = await git(['rev-parse', 'HEAD'])
  await git(['remote', 'add', 'sandbox', 'https://github.com/tlda-sandbox/example.git'])
  const credentials = path.join(root, 'app')
  await fs.mkdir(credentials)
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.app-id'), '1')
  await fs.writeFile(path.join(credentials, 'tlda-sandbox.pem'), privateKey, { mode: 0o600 })
  const preload = path.join(root, 'transport.mjs')
  await fs.writeFile(preload, transport)
  return {
    base, tip,
    async run(commits, reject, remoteTip = tip) {
      const command = execFile(process.execPath, ['--import', preload, entry, 'push', path.join(root, '.git')], {
        cwd: root, encoding: 'utf8', timeout: 20000,
        env: { ...process.env, TLDA_GITHUB_CREDENTIAL_DIR: credentials,
          TEST_PUSH_REJECT: reject ? 'yes' : 'no', TEST_REMOTE_TIP: remoteTip },
      })
      command.child.stdin.end(commits.map(commit => `${'0'.repeat(40)} ${commit} refs/heads/feature\n`).join(''))
      const result = await command
      return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    },
  }
}

test('queued duplicate events push the current local branch tip once', async t => {
  const repo = await setup(t)
  const records = await repo.run([repo.base, repo.base], false)
  const pushes = records.filter(row => row.state === 'pushing')
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].commit, repo.tip)
  assert.equal(records.filter(row => row.state === 'pushed').length, 1)
})

test('a rejected push is successful when the remote already names the requested commit', async t => {
  const repo = await setup(t)
  const records = await repo.run([repo.tip], true)
  assert.equal(records.filter(row => row.state === 'failed').length, 0)
  assert.equal(records.filter(row => row.state === 'pushed').length, 1)
  assert.match(records.at(-1).detail, /confirmed after rejection/)
})

test('a rejected push stays failed when the remote names a different commit', async t => {
  const repo = await setup(t)
  const records = await repo.run([repo.tip], true, repo.base)
  assert.equal(records.filter(row => row.state === 'failed').length, 1)
  assert.equal(records.filter(row => row.state === 'pushed').length, 0)
})

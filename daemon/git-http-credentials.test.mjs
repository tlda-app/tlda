import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitHttpHandler } from '../server/lib/git-http.mjs'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createGitProjectSync } from './git-project-sync.mjs'
import { credentialFreeGitUrl, gitHttpInvocation } from '../shared/git-http-credentials.mjs'

const execFile = promisify(execFileCallback)
const quiet = { info() {}, warn() {}, error() {} }
const git = async (cwd, args, options = {}) => (await execFile('git', args, { cwd, encoding: 'utf8', ...options })).stdout.trim()

test('HTTP credentials leave argv and config writes; scoped auth preserves existing environment', () => {
  const source = 'https://mini%3Atest:p%40ss%3Aword@example.test/git/paper'
  const env = { PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pack.threads', GIT_CONFIG_VALUE_0: '1' }
  const invocation = gitHttpInvocation(['push', source, 'HEAD:refs/heads/main'], { env, timeout: 123 })
  assert.equal(invocation.args[1], 'https://example.test/git/paper')
  assert.equal(invocation.options.env.GIT_CONFIG_COUNT, '2')
  assert.equal(invocation.options.env.GIT_CONFIG_KEY_1, 'http.https://example.test/git/paper.extraHeader')
  assert.equal(invocation.options.env.GIT_CONFIG_VALUE_1, `Authorization: Basic ${Buffer.from('mini:test:p@ss:word').toString('base64')}`)
  assert.equal(invocation.options.env.GIT_CONFIG_VALUE_0, '1')
  assert.equal(invocation.options.timeout, 123)
  assert.equal(env.GIT_CONFIG_COUNT, '1', 'caller environment is not mutated')
  const config = gitHttpInvocation(['remote', 'set-url', 'tlda', source], { env })
  assert.equal(config.args[3], 'https://example.test/git/paper')
  assert.equal(config.options.env, env, 'configuration writes receive no authentication header')
  assert.equal(credentialFreeGitUrl('/local/repository.git'), '/local/repository.git')
  assert.equal(credentialFreeGitUrl('git@example.test:paper.git'), 'git@example.test:paper.git')
  const tokenless = gitHttpInvocation(['fetch', 'https://daemon-test@example.test/git/paper'])
  assert.equal(tokenless.options.env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from('daemon-test:').toString('base64')}`)
})

test('real Git seed, caller override, proposal spawn and fetch authenticate without URL persistence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-git-http-credentials-'))
  const checkout = join(root, 'checkout'), bare = join(root, 'paper.git')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await git(root, ['init', '--bare', bare])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'transport test'])
  await git(checkout, ['config', 'user.email', 'transport@example.test'])
  await git(checkout, ['commit', '--allow-empty', '-m', 'seed'])
  const head = await git(checkout, ['rev-parse', 'HEAD'])
  const accepted = new Set(['daemon-token', 'caller-token'])
  const tokensSeen = []
  const handler = createGitHttpHandler({
    resolveIdentity: token => {
      tokensSeen.push(token)
      return accepted.has(token) ? { kind: 'operator' } : null
    },
    repositoryForProject: async () => ({ gitDir: bare }),
    admitProposal: async () => {},
  })
  const server = createServer((req, res) => {
    res.status = code => { res.statusCode = code; return res }
    handler(req, res, () => { res.statusCode = 404; res.end() }).catch(() => { res.statusCode = 500; res.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-test', server: origin,
    token: 'daemon-token', log: quiet,
  })
  t.after(() => manager.closeAll())
  await manager.pushHistorySeed('paper', checkout, head)
  assert.equal(await git(checkout, ['remote', 'get-url', 'tlda']), `${origin}/git/paper`)
  const configBeforeOverride = readFileSync(join(checkout, '.git/config'), 'utf8')
  assert.ok(!configBeforeOverride.includes('daemon-token'))
  assert.ok(!configBeforeOverride.includes('daemon-test@'))
  await manager.pushHistorySeed('paper', checkout, head, origin, 'caller-token')
  assert.equal(readFileSync(join(checkout, '.git/config'), 'utf8'), configBeforeOverride)
  assert.ok(tokensSeen.includes('daemon-token') && tokensSeen.includes('caller-token'))
  accepted.add('')
  await manager.pushHistorySeed('paper', checkout, head, origin, '')
  assert.ok(tokensSeen.includes(''), 'a tokenless role still sends the required Basic identity')
  assert.equal(readFileSync(join(checkout, '.git/config'), 'utf8'), configBeforeOverride)

  await git(bare, ['update-ref', 'refs/tlda/source/paper', head])
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-test', bindingId: 'binding',
    remote: manager.projectRemoteUrl('paper'), log: quiet,
  })
  assert.equal(await sync.fetchHead(), head, 'real upload-pack sees the environment header')
  const proposal = await sync.pushRevision(head, { exact: true })
  assert.equal(proposal.ok, true, 'incremental spawn push sees the environment header')
  assert.equal(await git(bare, ['rev-parse', proposal.proposalRef]), head)
  assert.ok(!JSON.stringify(proposal).includes('daemon-token'), 'Git output contains no URL credential')
  await git(bare, ['update-ref', 'refs/heads/main', head])
  manager.bindSource('paper', checkout)
  await manager.remoteOperation('paper', 'list', { fetch: true })
  assert.equal(await git(checkout, ['rev-parse', 'refs/remotes/tlda/main']), head,
    'named transport fetch retains Git tracking-ref semantics and authentication')
  const rejected = gitHttpInvocation(['ls-remote', `${origin.replace('://', '://daemon-test:wrong-token@')}/git/paper`])
  await assert.rejects(git(checkout, rejected.args, rejected.options), error => {
    assert.match(error.stderr, /Authentication failed|401|could not read Username/)
    assert.ok(!error.message.includes('wrong-token'))
    return true
  })
  assert.ok(tokensSeen.includes('wrong-token'), 'positive refusal control reached the gate')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCallback, spawn } from 'node:child_process'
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
  const env = { PATH: '/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pack.threads', GIT_CONFIG_VALUE_0: '1',
    GIT_TRACE: '1', GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0', GIT_TRACE2_EVENT: '/unused-trace', GIT_CURL_VERBOSE: '1' }
  const invocation = gitHttpInvocation(['push', source, 'HEAD:refs/heads/main'], { env, timeout: 123 })
  assert.equal(invocation.args[1], 'https://example.test/git/paper')
  assert.equal(invocation.options.env.GIT_CONFIG_COUNT, '3')
  assert.equal(invocation.options.env.GIT_CONFIG_KEY_1, 'http.https://example.test/git/paper.extraHeader')
  assert.equal(invocation.options.env.GIT_CONFIG_VALUE_1, `Authorization: Basic ${Buffer.from('mini:test:p@ss:word').toString('base64')}`)
  assert.equal(invocation.options.env.GIT_CONFIG_KEY_2, 'http.https://example.test/git/paper.followRedirects')
  assert.equal(invocation.options.env.GIT_CONFIG_VALUE_2, 'false')
  assert.equal(Object.keys(invocation.options.env).some(key => key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE'), false)
  assert.equal(invocation.options.env.GIT_CONFIG_VALUE_0, '1')
  assert.equal(invocation.options.timeout, 123)
  assert.equal(env.GIT_CONFIG_COUNT, '1', 'caller environment is not mutated')
  assert.equal(env.GIT_TRACE_REDACT, '0', 'tracing configuration in the parent is unchanged')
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

test('legacy remote listing hides userinfo before initialization without migrating config', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-git-legacy-url-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await git(root, ['init', '-b', 'main'])
  await git(root, ['config', 'user.name', 'transport test'])
  await git(root, ['config', 'user.email', 'transport@example.test'])
  await git(root, ['commit', '--allow-empty', '-m', 'seed'])
  await git(root, ['update-ref', 'refs/heads/tlda/paper', 'HEAD'])
  await git(root, ['remote', 'add', 'tlda', 'https://role:legacy-dummy@example.test/git/paper'])
  await git(root, ['remote', 'add', 'origin', 'https://user:origin-dummy@example.test/paper'])
  const before = readFileSync(join(root, '.git/config'), 'utf8')
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'daemon-test', server: 'https://example.test', log: quiet,
  })
  t.after(() => manager.closeAll())
  manager.bindSource('paper', root)
  const listed = await manager.remoteOperation('paper', 'list')
  assert.equal(listed.find(row => row.name === 'tlda').url, 'https://example.test/git/paper')
  assert.equal(listed.find(row => row.name === 'origin').url, 'https://example.test/paper')
  assert.doesNotMatch(JSON.stringify(listed), /legacy-dummy|origin-dummy/)
  assert.equal(readFileSync(join(root, '.git/config'), 'utf8'), before, 'listing needs no migration or config write')
  const added = await manager.remoteOperation('paper', 'add', { name: 'extra', url: 'https://user:extra-dummy@example.test/extra' })
  assert.equal(added.url, 'https://example.test/extra', 'new remote results are sanitized too')
})

// Real smart-HTTP Git for protocol controls: a public endpoint lets the test
// observe a redirected discovery and receive-pack without an auth challenge.
async function smartHttpRepository(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-git-http-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout'), bare = join(root, 'paper.git')
  await git(root, ['init', '--bare', bare])
  await git(bare, ['config', 'http.receivepack', 'true'])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'transport test'])
  await git(checkout, ['config', 'user.email', 'transport@example.test'])
  await git(checkout, ['commit', '--allow-empty', '-m', 'seed'])
  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    requests.push({ method: req.method, path: url.pathname, hasAuthorization: Boolean(req.headers.authorization) })
    const child = spawn('git', ['http-backend'], { env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] || '', CONTENT_LENGTH: req.headers['content-length'] || '',
      REMOTE_USER: 'public-test', REMOTE_ADDR: '127.0.0.1', SERVER_PROTOCOL: 'HTTP/1.1',
    }, stdio: ['pipe', 'pipe', 'pipe'] })
    const output = [], errors = []
    child.stdout.on('data', chunk => output.push(chunk))
    child.stderr.on('data', chunk => errors.push(chunk))
    child.on('error', () => { res.statusCode = 500; res.end('Git backend failed to start') })
    child.on('close', code => {
      if (res.writableEnded) return
      const body = Buffer.concat(output), boundary = body.indexOf('\r\n\r\n')
      if (code !== 0 || boundary < 0) { res.statusCode = 500; res.end(Buffer.concat(errors)); return }
      for (const line of body.subarray(0, boundary).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':'); if (colon < 0) continue
        const key = line.slice(0, colon), value = line.slice(colon + 1).trim()
        if (key.toLowerCase() === 'status') res.statusCode = Number(value.split(' ')[0])
        else res.setHeader(key, value)
      }
      res.end(body.subarray(boundary + 4))
    })
    child.stdin.on('error', () => {})
    req.pipe(child.stdin)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return { checkout, bare, requests, origin: `http://127.0.0.1:${server.address().port}` }
}

test('credentialed Git refuses a second-origin discovery redirect before any redirected RPC', async t => {
  const f = await smartHttpRepository(t)
  const withCredential = origin => origin.replace('://', '://role:redirect-dummy@') + '/paper.git'
  const control = gitHttpInvocation(['push', withCredential(f.origin), 'HEAD:refs/heads/control'])
  await git(f.checkout, control.args, control.options)
  assert.ok(f.requests.some(row => row.method === 'POST' && row.path === '/paper.git/git-receive-pack'),
    'the direct positive control must exercise real receive-pack')
  assert.equal(await git(f.bare, ['rev-parse', 'refs/heads/control']), await git(f.checkout, ['rev-parse', 'HEAD']))
  f.requests.length = 0
  let originalRequests = 0, originalAuthorized = false
  const original = createServer((req, res) => {
    originalRequests++; originalAuthorized ||= Boolean(req.headers.authorization)
    res.writeHead(301, { Location: f.origin + req.url }); res.end()
  })
  await new Promise(resolve => original.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { original.closeAllConnections(); original.close(resolve) }))
  const invocation = gitHttpInvocation(['push', withCredential(`http://127.0.0.1:${original.address().port}`), 'HEAD:refs/heads/redirected'])
  const failure = await git(f.checkout, invocation.args, invocation.options).then(() => null, error => error)
  assert.ok(originalRequests > 0 && originalAuthorized, 'the original credentialed request must reach the redirect')
  assert.deepEqual(f.requests, [], 'neither discovery nor RPC may reach the other origin')
  assert.ok(failure, 'the redirect must be refused')
})

test('inherited curl tracing cannot print a credentialed child Authorization header', async t => {
  const f = await smartHttpRepository(t)
  const credentialed = f.origin.replace('://', '://role:trace-dummy@') + '/paper.git'
  const inherited = { ...process.env, GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0', GIT_CURL_VERBOSE: '1' }
  const invocation = gitHttpInvocation(['ls-remote', credentialed], { env: inherited })
  // Deliberately re-enable unsafe tracing for a dummy-only positive control.
  const control = await execFile('git', invocation.args, { cwd: f.checkout, encoding: 'utf8',
    ...invocation.options, env: { ...invocation.options.env, GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0', GIT_CURL_VERBOSE: '1' } })
  const encoded = Buffer.from('role:trace-dummy').toString('base64')
  assert.ok(control.stderr.includes(encoded), 'unsafe tracing must actually expose the dummy header')
  const actual = await execFile('git', invocation.args, { cwd: f.checkout, encoding: 'utf8', ...invocation.options })
  assert.ok(!actual.stderr.includes(encoded), 'the credentialed child must not inherit unsafe tracing')
  assert.equal(inherited.GIT_TRACE_REDACT, '0', 'the parent environment is not mutated')
  assert.ok(f.requests.some(row => row.hasAuthorization), 'Git must still send its configured credential')
})

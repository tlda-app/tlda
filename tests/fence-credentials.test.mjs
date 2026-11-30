// Fenced shells authenticate Git to Overleaf (fetch only) and GitHub (the
// agent App per owner) through the fence gitconfig, and gh through its shim.
//
// The live tests contact git.overleaf.com and github.com with this machine's
// credentials and run only with TLDA_LIVE_CREDENTIALS=1.
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { fenceGitConfig, fenceLaunchEnv } from '../agent-launch/fence.mjs'
import { commandOwner } from '../agent-launch/gh-shim.mjs'
import { credential as githubCredential } from '../bin/git-credential-github-app.mjs'
import { credential as overleafCredential, gitPushAncestor } from '../bin/git-credential-overleaf.mjs'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const dummy = 'dummy-fence-token-6c1d'
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fence-credentials-'))
const gitEnv = (globalConfig, extra = {}) => ({
  PATH: process.env.PATH, HOME: os.homedir(), GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extra,
})

test('the fence gitconfig hands Git the Overleaf token file through the helper; an empty one has no helper', () => {
  const home = tmp()
  const tokenDir = path.join(home, '.config', 'tlda', 'credentials', 'overleaf')
  fs.mkdirSync(tokenDir, { recursive: true })
  fs.writeFileSync(path.join(tokenDir, 'git-token'), `${dummy}\n`, { mode: 0o600 })
  const config = path.join(home, 'gitconfig')
  fs.writeFileSync(config, fenceGitConfig({ root, home }))
  const request = 'protocol=https\nhost=git.overleaf.com\npath=644c0c6023ea92b18241cc87\n\n'
  const filled = spawnSync('git', ['credential', 'fill'], { input: request, encoding: 'utf8', env: gitEnv(config) })
  assert.equal(filled.status, 0, filled.stderr)
  assert.match(filled.stdout, new RegExp(`username=git\npassword=${dummy}\n`))
  const empty = path.join(home, 'empty')
  fs.writeFileSync(empty, '')
  const red = spawnSync('git', ['credential', 'fill'], { input: request, encoding: 'utf8', env: gitEnv(empty) })
  assert.notEqual(red.status, 0, 'an empty global config must not authenticate (control)')
  assert.equal(red.stdout.includes(dummy), false)
})

test('the fence gitconfig sends github.com requests with the repository path to the App helper', () => {
  const dir = tmp()
  const config = path.join(dir, 'gitconfig')
  fs.writeFileSync(config, fenceGitConfig({ root }))
  const listed = spawnSync('git', ['config', '--file', config, '--get', 'credential.https://github.com.usehttppath'], { encoding: 'utf8' })
  assert.equal(listed.stdout.trim(), 'true')
  const helper = spawnSync('git', ['config', '--file', config, '--get', 'credential.https://github.com.helper'], { encoding: 'utf8' })
  assert.match(helper.stdout, /bin\/git-credential-github-app\.mjs'$/m)
})

test('fenceLaunchEnv points Git at the generated config and puts the gh shim first on PATH', () => {
  const env = fenceLaunchEnv({ env: { PATH: '/usr/bin:/bin' }, existsSync: () => false })
  assert.equal(fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8'), fenceGitConfig())
  assert.equal(env.PATH.split(':')[0], path.join(root, 'agent-launch', 'fence-bin'))
})

test('the GitHub helper chooses the App from the repository owner and answers nothing else', async () => {
  const minted = []
  const mint = async owner => { minted.push(owner); return { token: dummy } }
  const ask = (lines) => githubCredential('get', `${lines.join('\n')}\n\n`, { mint })
  assert.equal(await ask(['protocol=https', 'host=github.com', 'path=tlda-sandbox/tlda.git']), `username=x-access-token\npassword=${dummy}\n\n`)
  assert.equal(await ask(['protocol=https', 'host=github.com', 'path=DavidAHirshberg/synthdid-paper.git']), `username=x-access-token\npassword=${dummy}\n\n`)
  assert.deepEqual(minted, ['tlda-sandbox', 'DavidAHirshberg'])
  for (const lines of [
    ['protocol=https', 'host=github.com', 'path=tlda-app/tlda.git'],
    ['protocol=http', 'host=github.com', 'path=tlda-sandbox/tlda.git'],
    ['protocol=https', 'host=gitlab.com', 'path=tlda-sandbox/tlda.git'],
    ['protocol=https', 'host=github.com', 'path=tlda-sandbox/tlda.git', 'username=someone'],
  ]) assert.equal(await ask(lines), '')
  const reports = []
  assert.equal(await githubCredential('get', 'protocol=https\nhost=github.com\n\n', { mint, report: m => reports.push(m) }), '')
  assert.match(reports[0], /useHttpPath/)
  for (const op of ['store', 'erase']) assert.equal(await githubCredential(op, 'protocol=https\nhost=github.com\npath=tlda-sandbox/tlda\n\n', { mint }), '')
})

test('the Overleaf helper withholds the token from a push unless an approval reference is supplied', () => {
  const request = 'protocol=https\nhost=git.overleaf.com\n\n'
  const env = { OVERLEAF_TOKEN: dummy }
  const reports = []
  const ask = (ancestry, extra = {}) => overleafCredential('get', request, { ...env, ...extra }, spawnSync, m => reports.push(m), { pushAncestor: () => ancestry })
  assert.equal(ask({ push: false }), `username=git\npassword=${dummy}\n\n`)
  assert.equal(ask({ push: true, pid: 42 }), '')
  assert.match(reports.pop(), /withheld: this request serves a push \(Git process 42\)/)
  assert.equal(ask(null), '')
  assert.match(reports.pop(), /could not be read/)
  assert.equal(ask({ push: true, pid: 42 }, { TLDA_PUSH_APPROVAL_ID: 'please' }), '')
  assert.equal(ask({ push: true, pid: 42 }, { TLDA_PUSH_APPROVAL_ID: 'chat#123456' }), `username=git\npassword=${dummy}\n\n`)
  assert.equal(reports.every(m => !m.includes(dummy)), true)
})

test('push ancestry is read from the real Git process tree: fetch is not a push, push is', async () => {
  const dir = tmp()
  const log = path.join(dir, 'ancestry.jsonl')
  const probe = path.join(dir, 'probe.mjs')
  fs.writeFileSync(probe, `import fs from 'node:fs'
import { gitPushAncestor } from ${JSON.stringify(path.join(root, 'bin', 'git-credential-overleaf.mjs'))}
fs.readFileSync(0)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(gitPushAncestor()) + '\\n')
`)
  const server = http.createServer((_req, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/project`
    const repo = path.join(dir, 'repo')
    spawnSync('git', ['init', '-q', repo])
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'])
    const config = ['-c', 'credential.helper=', '-c', `credential.helper=!node ${probe}`]
    const env = gitEnv('/dev/null')
    // Asynchronous: this process also serves the 401s Git is waiting on.
    const git = args => new Promise(resolve => spawn('git', ['-C', repo, ...config, ...args], { env, stdio: 'ignore' }).on('close', resolve))
    await git(['ls-remote', url])
    await git(['push', url, 'HEAD:refs/heads/main'])
  } finally {
    server.close()
  }
  const [fetch, push] = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(fetch, { push: false })
  assert.equal(push.push, true)
})

test('gh shim resolves the owner from --repo, GH_REPO, an api path, then the remotes gh would pick', () => {
  const noGit = () => ({ status: 1, stdout: '' })
  assert.equal(commandOwner(['pr', 'list', '-R', 'tlda-sandbox/tlda'], { env: {}, run: noGit }), 'tlda-sandbox')
  assert.equal(commandOwner(['pr', 'list', '--repo=https://github.com/tlda-labs/x'], { env: {}, run: noGit }), 'tlda-labs')
  assert.equal(commandOwner(['issue', 'list'], { env: { GH_REPO: 'github.com/davidahirshberg/x' }, run: noGit }), 'davidahirshberg')
  assert.equal(commandOwner(['api', '/repos/tlda-labs/x/pulls'], { env: {}, run: noGit }), 'tlda-labs')
  const remotes = (lines, resolved = '') => (_cmd, args) => ({
    status: 0, stdout: args.includes('^remote\\..*\\.url$') ? lines.join('\n') : resolved,
  })
  const urls = ['remote.fork.url https://github.com/davidahirshberg/tlda.git', 'remote.origin.url git@github.com:tlda-sandbox/tlda.git']
  assert.equal(commandOwner(['pr', 'list'], { env: {}, run: remotes(urls) }), 'tlda-sandbox')
  assert.equal(commandOwner(['pr', 'list'], { env: {}, run: remotes(urls, 'remote.fork.gh-resolved base') }), 'davidahirshberg')
  assert.equal(commandOwner(['--version'], { env: {}, run: noGit }), null)
})

// --- Live: this machine's credentials, git.overleaf.com and github.com ------

const live = process.env.TLDA_LIVE_CREDENTIALS === '1'
const overleafTokenFile = path.join(os.homedir(), '.config', 'tlda', 'credentials', 'overleaf', 'git-token')
const overleafProject = process.env.TLDA_LIVE_OVERLEAF_PROJECT || '644c0c6023ea92b18241cc87'
const githubRepos = ['tlda-labs/grammar-bot', 'davidahirshberg/synthdid-paper', 'tlda-sandbox/tlda']

function runSampled(args, options) {
  // Sample every process's argv while the command runs.
  return new Promise((resolve) => {
    const samples = []
    let done = false
    const sample = () => {
      if (done) return
      const ps = spawnSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8' })
      samples.push(ps.stdout)
      setTimeout(sample, 2)
    }
    const child = spawn('git', args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    sample()
    child.on('close', status => { done = true; resolve({ status, stdout, stderr, samples }) })
  })
}

test('live: a fenced ls-remote authenticates to Overleaf and each owner\'s private GitHub repo, with no token in argv', { skip: !live && 'set TLDA_LIVE_CREDENTIALS=1' }, async () => {
  const env = { ...gitEnv(fenceLaunchEnv().GIT_CONFIG_GLOBAL), TMPDIR: os.tmpdir() }
  const overleafToken = fs.readFileSync(overleafTokenFile, 'utf8').trim()
  for (const url of [`https://git.overleaf.com/${overleafProject}`, ...githubRepos.map(r => `https://github.com/${r}.git`)]) {
    // Control: main's empty global config cannot authenticate.
    const red = spawnSync('git', ['ls-remote', url], { encoding: 'utf8', env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    assert.notEqual(red.status, 0, `${url} must need credentials for this check to mean anything`)
    const result = await runSampled(['ls-remote', url], { env })
    assert.equal(result.status, 0, `${url}: ${result.stderr}`)
    assert.match(result.stdout, /\trefs\/heads\//)
    // The sampler saw the transport, so an absent token is evidence.
    assert.ok(result.samples.some(s => s.includes('git-remote-https') || s.includes('git-credential-')), `${url}: ps never observed the transport`)
    const all = result.samples.join('\n')
    assert.equal(all.includes(overleafToken), false, 'the Overleaf token appeared in a process argv')
    assert.equal(/\bgh[ps]_[A-Za-z0-9]{20,}/.test(all), false, 'a GitHub token appeared in a process argv')
    assert.equal((result.stdout + result.stderr).includes(overleafToken), false)
  }
})

test('live: an unapproved Overleaf push is refused before Overleaf sees a credential', { skip: !live && 'set TLDA_LIVE_CREDENTIALS=1' }, () => {
  // A project id that does not exist: even a broken refusal cannot change a paper.
  const url = 'https://git.overleaf.com/000000000000000000000000'
  const dir = tmp()
  spawnSync('git', ['init', '-q', dir])
  spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'])
  const env = { ...gitEnv(fenceLaunchEnv().GIT_CONFIG_GLOBAL) }
  delete env.TLDA_PUSH_APPROVAL_ID
  const push = spawnSync('git', ['-C', dir, 'push', url, 'HEAD:refs/heads/master'], { encoding: 'utf8', env })
  assert.notEqual(push.status, 0)
  assert.match(push.stderr, /Overleaf credential withheld: this request serves a push/)
  assert.match(push.stderr, /could not read (?:Username|Password)/)
  // Control: the same config does authenticate a fetch of that URL, so the
  // refusal above is the push guard and not a missing credential.
  const fetch = spawnSync('git', ['-C', dir, 'ls-remote', url], { encoding: 'utf8', env })
  assert.doesNotMatch(fetch.stderr, /could not read (?:Username|Password)|withheld/)
})

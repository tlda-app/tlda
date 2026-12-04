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
import { commandOwner, main as ghShim, SHIM_DIR } from '../agent-launch/gh-shim.mjs'
import { appForOwner } from '../shared/github-app.mjs'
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
  assert.equal(env.TLDA_FENCED_SHELL, '1')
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

test('qtm285 gets no GitHub credential: no agent shell may hold a token that can publish the course site', async () => {
  assert.equal(appForOwner('qtm285'), null)
  const mint = async () => assert.fail('no token may be minted for qtm285')
  for (const repo of ['qtm285/qtm285.github.io.git', 'QTM285/pages-topology-test']) {
    assert.equal(await githubCredential('get', `protocol=https\nhost=github.com\npath=${repo}\n\n`, { mint }), '')
  }
  const reports = []
  const fake = fakeGh()
  const status = await ghShim(['api', '/repos/qtm285/qtm285.github.io'], {
    env: { TLDA_FENCED_SHELL: '1', PATH: fake.dir }, mint, run: fake.run, stderr: { write: m => reports.push(m) },
  })
  assert.equal(status, 0)
  assert.equal(fake.calls[0].env.GH_TOKEN, undefined)
  assert.match(reports.join(''), /owner qtm285 has no agent GitHub App/)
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
  // bash-guard's name and format work too.
  for (const value of ['chat#123456', '#123456']) {
    assert.equal(ask({ push: true, pid: 42 }, { OVERLEAF_PUSH_APPROVED: value }), `username=git\npassword=${dummy}\n\n`)
  }
  assert.equal(ask({ push: true, pid: 42 }, { OVERLEAF_PUSH_APPROVED: 'yes' }), '')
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

// A stand-in gh for the shim to find on PATH: records its argv and whether a
// token reached it, and nothing else.
function fakeGh() {
  const dir = tmp()
  const file = path.join(dir, 'gh')
  fs.writeFileSync(file, `#!/bin/sh\nprintf 'args=%s\\n' "$*"\nprintf 'token=%s\\n' "\${GH_TOKEN:+set}"\nprintf 'marker=%s\\n' "\${SHIM_MARKER:-}"\n`, { mode: 0o755 })
  const calls = []
  return { dir, file, calls, run: (cmd, args, opts) => { calls.push({ cmd, args, env: opts.env }); return { status: 0 } } }
}

test('outside a fence the gh shim, even through a symlink, execs the next gh with argv and environment untouched', () => {
  const fake = fakeGh()
  const linkDir = tmp()
  fs.symlinkSync(path.join(SHIM_DIR, 'gh'), path.join(linkDir, 'gh'))
  const env = { HOME: os.homedir(), PATH: `${linkDir}:${SHIM_DIR}:${fake.dir}:/usr/bin:/bin`, SHIM_MARKER: 'kept' }
  const args = ['api', '/repos/tlda-sandbox/tlda', '--jq', '.a b']
  const result = spawnSync(path.join(linkDir, 'gh'), args, { encoding: 'utf8', env })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `args=${args.join(' ')}\ntoken=\nmarker=kept\n`)
  assert.equal(result.stderr, '')
  // No process in between: a shell that execs the shim ends up as gh itself,
  // so gh reports the shell's own pid.
  const pidDir = tmp()
  fs.writeFileSync(path.join(pidDir, 'gh'), '#!/bin/sh\necho "$$"\n', { mode: 0o755 })
  const pid = spawnSync('/bin/sh', ['-c', `echo "$$"; exec ${JSON.stringify(path.join(linkDir, 'gh'))} x`], {
    encoding: 'utf8', env: { HOME: os.homedir(), PATH: `${linkDir}:${pidDir}:/usr/bin:/bin` },
  })
  assert.equal(pid.status, 0, pid.stderr)
  const [shellPid, ghPid] = pid.stdout.trim().split('\n')
  assert.equal(ghPid, shellPid)
})

test('inside a fence the gh shim hands the real gh an App token for a mapped owner and none otherwise', async () => {
  const minted = []
  const mint = async owner => { minted.push(owner); return { token: dummy } }
  const fake = fakeGh()
  const env = { TLDA_FENCED_SHELL: '1', PATH: `${SHIM_DIR}:${fake.dir}` }
  assert.equal(await ghShim(['pr', 'list', '-R', 'tlda-sandbox/tlda'], { env, mint, run: fake.run, stderr: { write: () => {} } }), 0)
  assert.equal(fake.calls[0].cmd, fake.file)
  assert.deepEqual(fake.calls[0].args, ['pr', 'list', '-R', 'tlda-sandbox/tlda'])
  assert.equal(fake.calls[0].env.GH_TOKEN, dummy)
  assert.deepEqual(minted, ['tlda-sandbox'])
  // Outside a fence the in-process path mints nothing either.
  assert.equal(await ghShim(['pr', 'list', '-R', 'tlda-sandbox/tlda'], { env: { PATH: fake.dir }, mint, run: fake.run }), 0)
  assert.equal(fake.calls[1].env.GH_TOKEN, undefined)
  assert.deepEqual(minted, ['tlda-sandbox'])
  // The real fenced process: an owner with no App gets gh without a token and one note.
  const result = spawnSync(path.join(SHIM_DIR, 'gh'), ['api', '/repos/tlda-app/tlda'], {
    encoding: 'utf8', env: { HOME: os.homedir(), TLDA_FENCED_SHELL: '1', PATH: `${SHIM_DIR}:${fake.dir}:${process.env.PATH}` },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'args=api /repos/tlda-app/tlda\ntoken=\nmarker=\n')
  assert.match(result.stderr, /owner tlda-app has no agent GitHub App/)
})

test('gh shim resolves the owner from --repo, GH_REPO, an api path, repo subcommand args, then the remotes gh would pick', () => {
  const noGit = () => ({ status: 1, stdout: '' })
  assert.equal(commandOwner(['pr', 'list', '-R', 'tlda-sandbox/tlda'], { env: {}, run: noGit }), 'tlda-sandbox')
  assert.equal(commandOwner(['pr', 'list', '--repo=https://github.com/tlda-labs/x'], { env: {}, run: noGit }), 'tlda-labs')
  assert.equal(commandOwner(['issue', 'list'], { env: { GH_REPO: 'github.com/davidahirshberg/x' }, run: noGit }), 'davidahirshberg')
  assert.equal(commandOwner(['api', '/repos/tlda-labs/x/pulls'], { env: {}, run: noGit }), 'tlda-labs')
  assert.equal(commandOwner(['api', '-X', 'POST', '/orgs/tlda-sandbox/repos', '-f', 'name=lean-library'], { env: {}, run: noGit }), 'tlda-sandbox')
  const remotes = (lines, resolved = '') => (_cmd, args) => ({
    status: 0, stdout: args.includes('^remote\\..*\\.url$') ? lines.join('\n') : resolved,
  })
  const urls = ['remote.fork.url https://github.com/davidahirshberg/tlda.git', 'remote.origin.url git@github.com:tlda-sandbox/tlda.git']
  assert.equal(commandOwner(['pr', 'list'], { env: {}, run: remotes(urls) }), 'tlda-sandbox')
  assert.equal(commandOwner(['pr', 'list'], { env: {}, run: remotes(urls, 'remote.fork.gh-resolved base') }), 'davidahirshberg')
  // Positional OWNER/REPO on `gh repo <subcommand>` overrides the cwd git remote.
  const davidCwd = remotes(['remote.origin.url https://github.com/davidahirshberg/other.git'])
  assert.equal(commandOwner(['repo', 'create', 'tlda-sandbox/lean-library', '--private'], { env: {}, run: davidCwd }), 'tlda-sandbox')
  assert.equal(commandOwner(['repo', 'create', '--private', '-d', 'a/b', '--source', '../foo', 'tlda-sandbox/lean-library'], { env: {}, run: davidCwd }), 'tlda-sandbox')
  assert.equal(commandOwner(['repo', 'create', 'lean-library', '--private'], { env: {}, run: davidCwd }), 'davidahirshberg')
  assert.equal(commandOwner(['repo', 'view', 'tlda-sandbox/lean-library', '--json', 'url'], { env: {}, run: davidCwd }), 'tlda-sandbox')
  assert.equal(commandOwner(['repo', 'clone', 'tlda-sandbox/lean-library', '--', '--depth', '1'], { env: {}, run: davidCwd }), 'tlda-sandbox')
  assert.equal(commandOwner(['repo', 'list', '--source', 'tlda-sandbox'], { env: {}, run: davidCwd }), 'tlda-sandbox')
  assert.equal(commandOwner(['repo', 'fork', 'someone/repo', '--org', 'tlda-sandbox'], { env: {}, run: davidCwd }), 'tlda-sandbox')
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

test('live: the fenced gh shim reaches a private repository with an App token', { skip: !live && 'set TLDA_LIVE_CREDENTIALS=1' }, () => {
  const env = { ...process.env, ...fenceLaunchEnv() }
  delete env.GH_TOKEN; delete env.GITHUB_TOKEN
  const ok = spawnSync('gh', ['api', '/repos/tlda-sandbox/tlda', '--jq', '.private'], { encoding: 'utf8', env })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout.trim(), 'true')
  // Control: the same command outside a fence has no token.
  const outside = spawnSync('gh', ['api', '/repos/tlda-sandbox/tlda', '--jq', '.private'], { encoding: 'utf8', env: { ...env, TLDA_FENCED_SHELL: '' } })
  assert.notEqual(outside.status, 0)
})

test('live: an unapproved Overleaf push is refused before Overleaf sees a credential', { skip: !live && 'set TLDA_LIVE_CREDENTIALS=1' }, () => {
  // A project id that does not exist: even a broken refusal cannot change a paper.
  const url = 'https://git.overleaf.com/000000000000000000000000'
  const dir = tmp()
  spawnSync('git', ['init', '-q', dir])
  spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'])
  const env = { ...gitEnv(fenceLaunchEnv().GIT_CONFIG_GLOBAL) }
  delete env.TLDA_PUSH_APPROVAL_ID
  delete env.OVERLEAF_PUSH_APPROVED
  const push = spawnSync('git', ['-C', dir, 'push', url, 'HEAD:refs/heads/master'], { encoding: 'utf8', env })
  assert.notEqual(push.status, 0)
  assert.match(push.stderr, /Overleaf credential withheld: this request serves a push/)
  assert.match(push.stderr, /could not read (?:Username|Password)/)
  // Control: the same config does authenticate a fetch of that URL, so the
  // refusal above is the push guard and not a missing credential.
  const fetch = spawnSync('git', ['-C', dir, 'ls-remote', url], { encoding: 'utf8', env })
  assert.doesNotMatch(fetch.stderr, /could not read (?:Username|Password)|withheld/)
})

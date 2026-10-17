import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import ts from 'typescript'

const script = new URL('./role-deploy.mjs', import.meta.url)
const source = fs.readFileSync(script, 'utf8')
const parsed = ts.createSourceFile('role-deploy.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
const functions = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && node.name.text !== 'install')
  .map(node => node.getText(parsed)).join('\n')
const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function fixture(t, swapped = true) {
  const role = fs.mkdtempSync(join(tmpdir(), 'tlda-rollback-hold-'))
  t.after(() => fs.rmSync(role, { recursive: true, force: true }))
  const seed = join(role, 'seed'), checkout = join(role, 'checkout'), previous = join(role, '.previous'), candidate = join(role, '.candidate')
  fs.mkdirSync(seed)
  git(seed, 'init', '-b', 'main')
  git(seed, 'config', 'user.email', 'test@example.invalid')
  git(seed, 'config', 'user.name', 'Lifecycle test')
  fs.mkdirSync(join(seed, 'server/routes'), { recursive: true })
  fs.writeFileSync(join(seed, '.gitignore'), 'dist/\nserver/build-info.json\n')
  const paths = ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs']
  const old = 'export const value = 1 // TLDA_PREVIEW_COPY_HOST peerCheckFor\n'
  const next = old.replace('= 1', '= 2')
  for (const path of paths) fs.writeFileSync(join(seed, path), old)
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'old source')
  const fromSha = git(seed, 'rev-parse', 'HEAD')
  for (const path of paths) fs.writeFileSync(join(seed, path), next)
  const patch = git(seed, 'diff', '--binary') + '\n'
  for (const path of paths) fs.writeFileSync(join(seed, path), old)
  git(seed, 'checkout', '-b', 'candidate-source')
  fs.writeFileSync(join(seed, 'candidate.txt'), 'candidate\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'candidate source')
  const candidateSha = git(seed, 'rev-parse', 'HEAD')
  execFileSync('git', ['clone', '--bare', '--local', seed, join(role, 'deploy.git')], { stdio: 'pipe' })
  const clone = (path, branch) => {
    execFileSync('git', ['clone', '--local', '--branch', branch, seed, path], { stdio: 'pipe' })
    if (branch !== 'main') git(path, 'branch', '-m', 'main')
  }
  clone(checkout, swapped ? 'candidate-source' : 'main')
  if (swapped) clone(previous, 'main')
  fs.mkdirSync(join(role, 'bin'))
  fs.mkdirSync(join(role, 'config/overlays'), { recursive: true })
  fs.mkdirSync(join(role, 'run'))
  fs.mkdirSync(join(role, 'deploy.git/deploy-logs'), { recursive: true })
  const actions = join(role, 'actions')
  // These are inert command markers, never application or machine-role scripts.
  fs.writeFileSync(join(role, 'bin/role-stop.sh'), 'printf "stop\\n" >> "$TASK_TEST_ACTIONS"\nexit 0\n')
  fs.writeFileSync(join(role, 'bin/role-start.sh'), 'printf "start\\n" >> "$TASK_TEST_ACTIONS"\nexit 9\n')
  fs.writeFileSync(join(role, 'config/overlays/receiver.patch'), patch)
  const config = { testingOrigin: 'https://testing.example.invalid', previewOrigin: 'https://preview.example.invalid', verifySeconds: 1,
    receiverOverlay: { name: 'receiver', file: 'config/overlays/receiver.patch', sha256: createHash('sha256').update(patch).digest('hex') },
    rollbackStartHold: { fromSha, candidateSha } }
  fs.writeFileSync(join(role, 'config/deploy.json'), JSON.stringify(config))
  const attempt = { sha: candidateSha, before: { sha: fromSha, dirty: true }, phase: 'cutover',
    pid: 0, signature: null, parent: 0, parentSignature: null, previous, candidate,
    log: join(role, 'deploy.git/deploy-logs/attempt.log'), rollbackStartHold: config.rollbackStartHold }
  fs.writeFileSync(attempt.log, '')
  const lock = join(role, 'run/deploy.json')
  if (swapped) fs.writeFileSync(lock, JSON.stringify(attempt))
  return { role, checkout, previous, candidate, fromSha, candidateSha, config, attempt, lock, actions }
}

function command(h, mode, ...args) {
  return spawnSync(process.execPath, [script.pathname, mode, h.role, ...args], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, TASK_TEST_ACTIONS: h.actions },
    input: `${h.fromSha} ${h.candidateSha} refs/heads/main\n`,
  })
}

// Execute unchanged source function bodies. Preparation/build/health boundaries
// are controlled here; recover/ref/post below also use the actual isolated CLI.
function controls(h, { failCandidate = false, failStop = false, failRestore = false } = {}) {
  const events = []
  const before = { sha: h.fromSha, dirty: true }
  const context = vm.createContext({ ...fs, join, dirname, resolve, createHash, execFileSync,
    role: h.role, repo: join(h.role, 'deploy.git'), checkout: h.checkout, lock: h.lock,
    configPath: join(h.role, 'config/deploy.json'), gitEnv: { ...process.env },
    zero: '0'.repeat(40), receiverPaths: ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs'],
    listeners: ['testing', 'preview', 'static', 'executor', 'voice'],
    rollingBack: false, stage: '', abortReason: undefined, logFd: undefined,
    process: { pid: process.pid, ppid: 1, env: {}, on() {}, stderr: { on() {} } },
    setInterval: () => 0, clearInterval() {}, console, URL,
  })
  vm.runInContext(functions, context)
  Object.assign(context, {
    emit: message => events.push(message), identity: () => 'test identity', alive: () => false,
    stdin: async () => [[h.fromSha, h.candidateSha, 'refs/heads/main']],
    snapshot: () => before,
    verifyOnce: async () => events.push('verify-before'),
    verify: async () => events.push('verify-running'),
    startChild: () => ({ stdin: { end() {} }, stdout: { pipe() {} }, result: Promise.resolve() }),
    run: async (name, executable, args) => {
      context.stage = name
      events.push(name)
      if (failStop && name === 'rollback stop') throw new Error('stop control failed')
      if (name === 'start candidate role' && failCandidate) throw new Error('candidate control failed')
      if (name === 'rollback start') throw new Error('unsafe old start control')
      if (executable === 'git') execFileSync(executable, args, { stdio: 'pipe' })
      if (name === 'type and client build') {
        fs.mkdirSync(join(context.attempt.candidate, 'dist'))
        fs.writeFileSync(join(context.attempt.candidate, 'dist/index.html'), 'built control')
      }
    },
    renameSync: (from, to) => {
      if (failRestore && from === context.attempt?.previous) throw new Error('restore control failed')
      fs.renameSync(from, to)
    },
  })
  for (const name of context.listeners) fs.writeFileSync(join(h.role, 'run', `${name}.child.pid`), '123')
  return { context, events, close() { if (context.logFd !== undefined) { fs.closeSync(context.logFd); context.logFd = undefined } } }
}

test('actual recover restores old checkout but holds before old start, retaining attempt and candidate on repeat', t => {
  const h = fixture(t)
  // The pre-saved operation pin, not a later config read, controls recovery.
  delete h.config.rollbackStartHold
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify(h.config))
  const first = command(h, 'recover')
  assert.equal(first.status, 1)
  assert.match(first.stderr, /ROLLBACK START HELD/)
  assert.equal(fs.readFileSync(h.actions, 'utf8'), 'stop\n')
  assert.equal(git(h.checkout, 'rev-parse', 'HEAD'), h.fromSha)
  const held = JSON.parse(fs.readFileSync(h.lock))
  assert.equal(held.phase, 'rollback-start-held')
  assert.equal(held.rollbackStart.attempted, false)
  assert.equal(held.rollbackStart.stopCommandExit, 0)
  assert.equal(held.rollbackStart.checkoutSha, h.fromSha)
  assert.equal(fs.existsSync(h.candidate), true)
  const bytes = fs.readFileSync(h.lock, 'utf8')
  const repeated = command(h, 'recover')
  assert.equal(repeated.status, 1)
  assert.match(repeated.stderr, /remains held/)
  assert.equal(fs.readFileSync(h.actions, 'utf8'), 'stop\n')
  assert.equal(fs.readFileSync(h.lock, 'utf8'), bytes)
  assert.equal(command(h, 'post').status, 1, 'post cannot finalize a held attempt')
  assert.equal(fs.readFileSync(h.lock, 'utf8'), bytes)
})

test('actual ref-abort retains held state and repeated ref/recover cannot clean it up', t => {
  const h = fixture(t)
  h.attempt.phase = 'verified'
  fs.writeFileSync(h.lock, JSON.stringify(h.attempt))
  const result = command(h, 'ref', 'aborted')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ROLLBACK START HELD/)
  assert.equal(fs.readFileSync(h.actions, 'utf8'), 'stop\n')
  assert.equal(fs.existsSync(h.candidate), true)
  const bytes = fs.readFileSync(h.lock, 'utf8')
  assert.equal(command(h, 'ref', 'aborted').status, 1)
  assert.equal(command(h, 'recover').status, 1)
  assert.equal(fs.readFileSync(h.lock, 'utf8'), bytes)
})

test('actual stop failure and wrong restored checkout never reach old start or clear the attempt', t => {
  const stopped = fixture(t)
  fs.writeFileSync(join(stopped.role, 'bin/role-stop.sh'), 'printf "stop-failed\\n" >> "$TASK_TEST_ACTIONS"\nexit 7\n')
  const stop = command(stopped, 'recover')
  assert.equal(stop.status, 1)
  assert.equal(fs.readFileSync(stopped.actions, 'utf8'), 'stop-failed\n')
  assert.equal(fs.existsSync(stopped.lock), true)
  assert.equal(git(stopped.checkout, 'rev-parse', 'HEAD'), stopped.candidateSha)

  const wrong = fixture(t)
  git(wrong.previous, 'checkout', '-b', 'wrong-restored-revision', 'origin/candidate-source')
  const restore = command(wrong, 'recover')
  assert.equal(restore.status, 1)
  assert.match(restore.stderr, /restored checkout does not match/)
  assert.equal(fs.readFileSync(wrong.actions, 'utf8'), 'stop\n')
  assert.equal(fs.existsSync(wrong.lock), true)
  assert.equal(JSON.parse(fs.readFileSync(wrong.lock)).rollbackStart, undefined)
})

test('pre failure preserves held phase, captured pin and cleanup artifacts', async t => {
  const h = fixture(t, false), c = controls(h, { failCandidate: true })
  t.after(() => c.close())
  await assert.rejects(c.context.pre(), /ROLLBACK START HELD/)
  const held = JSON.parse(fs.readFileSync(h.lock))
  assert.equal(held.phase, 'rollback-start-held')
  assert.deepEqual(held.rollbackStartHold, h.config.rollbackStartHold)
  assert.equal(held.rollbackStart.checkoutSha, h.fromSha)
  assert.equal(fs.existsSync(c.context.attempt.candidate), true)
  assert.equal(c.events.includes('rollback start'), false)
  assert.equal(c.events.includes('verify-running'), false)
})

test('mismatched and malformed pins refuse before cutover with ordinary preparation cleanup', async t => {
  for (const changed of ['fromSha', 'candidateSha', 'malformed']) {
    const h = fixture(t, false)
    const hold = { ...h.config.rollbackStartHold }
    if (changed === 'malformed') hold.fromSha = []
    else hold[changed] = 'f'.repeat(40)
    h.config.rollbackStartHold = hold
    fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify(h.config))
    const c = controls(h)
    try {
      await assert.rejects(c.context.pre(), /rollbackStartHold/)
      assert.equal(c.events.includes('stop role and release ports'), false)
      assert.equal(c.events.includes('start candidate role'), false)
      assert.equal(git(h.checkout, 'rev-parse', 'HEAD'), h.fromSha)
      assert.equal(fs.existsSync(h.lock), false)
    } finally { c.close() }
  }
})

test('stop or restore failure retains pinned rollback-failed attempt without old start', async t => {
  for (const failure of [{ failStop: true }, { failRestore: true }]) {
    const h = fixture(t, false), c = controls(h, { failCandidate: true, ...failure })
    try {
      await assert.rejects(c.context.pre(), /control failed/)
      const held = JSON.parse(fs.readFileSync(h.lock))
      assert.equal(held.phase, 'rollback-failed')
      assert.deepEqual(held.rollbackStartHold, h.config.rollbackStartHold)
      assert.equal(held.rollbackStart, undefined)
      assert.equal(c.events.includes('rollback start'), false)
    } finally { c.close() }
  }
})

test('healthy pinned candidate still starts and actual post accepts and cleans normally', async t => {
  const h = fixture(t, false), c = controls(h)
  t.after(() => c.close())
  await c.context.pre()
  assert.equal(c.events.filter(event => event === 'start candidate role').length, 1)
  assert.equal(c.events.includes('verify-running'), true)
  assert.equal(JSON.parse(fs.readFileSync(h.lock)).phase, 'verified')
  git(join(h.role, 'deploy.git'), 'update-ref', 'refs/heads/main', h.candidateSha)
  const post = command(h, 'post')
  assert.equal(post.status, 0, post.stderr)
  assert.equal(fs.existsSync(h.lock), false)
  assert.equal(fs.existsSync(c.context.attempt.previous), false)
  assert.equal(git(h.checkout, 'rev-parse', 'HEAD'), h.candidateSha)
})

test('accepted verified recovery finalizes healthy candidate; held phase never verifies stopped services', async t => {
  const h = fixture(t), c = controls(h)
  t.after(() => c.close())
  h.attempt.phase = 'verified'
  fs.writeFileSync(h.lock, JSON.stringify(h.attempt))
  git(join(h.role, 'deploy.git'), 'update-ref', 'refs/heads/main', h.candidateSha)
  await c.context.recover()
  assert.equal(c.events.includes('verify-running'), true)
  assert.equal(c.events.includes('rollback stop'), false)
  assert.equal(fs.existsSync(h.lock), false)
  assert.equal(fs.existsSync(h.previous), false)
})

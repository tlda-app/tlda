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

// Inert command markers standing for the role scripts, never the real ones. The
// seed carries them as the candidate's scripts and the scratch role has the same
// bytes installed, so a deploy that installs them changes nothing.
const INERT = {
  'role-apply-preview-config.sh': '# inert\n',
  'role-deploy.mjs': '// inert\n',
  'role-ports.sh': '# inert\n',
  'role-serve.sh': '# inert\n',
  'role-start.sh': 'printf "start\\n" >> "$TASK_TEST_ACTIONS"\nexit 9\n',
  'role-status.sh': '# inert\n',
  'role-stop.sh': 'printf "stop\\n" >> "$TASK_TEST_ACTIONS"\nexit 0\n',
}
const INERT_HASHES = Object.fromEntries(Object.entries(INERT).map(([name, text]) => [name, createHash('sha256').update(text).digest('hex')]))

function fixture(t, swapped = true) {
  const role = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tlda-rollback-hold-')))
  t.after(() => fs.rmSync(role, { recursive: true, force: true }))
  const seed = join(role, 'seed'), checkout = join(role, 'checkout'), previous = join(role, '.previous'), candidate = join(role, '.candidate')
  fs.mkdirSync(seed)
  git(seed, 'init', '-b', 'main')
  git(seed, 'config', 'user.email', 'test@example.invalid')
  git(seed, 'config', 'user.name', 'Lifecycle test')
  fs.mkdirSync(join(seed, 'server/routes'), { recursive: true })
  fs.mkdirSync(join(seed, 'scripts/imac-role'), { recursive: true })
  for (const [name, text] of Object.entries(INERT)) fs.writeFileSync(join(seed, 'scripts/imac-role', name), text)
  fs.writeFileSync(join(seed, '.gitignore'), 'dist/\nserver/build-info.json\n')
  const paths = ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs']
  const old = 'export const value = 1 // TLDA_PREVIEW_COPY_HOST peerCheckFor\n'
  for (const path of paths) fs.writeFileSync(join(seed, path), old)
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'old source')
  const fromSha = git(seed, 'rev-parse', 'HEAD')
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
  fs.mkdirSync(join(role, 'config'), { recursive: true })
  fs.mkdirSync(join(role, 'run'))
  fs.mkdirSync(join(role, 'deploy.git/deploy-logs'), { recursive: true })
  const actions = join(role, 'actions')
  // These are inert command markers, never application or machine-role scripts.
  for (const [name, text] of Object.entries(INERT)) fs.writeFileSync(join(role, 'bin', name), text)
  fs.writeFileSync(join(role, 'R'), '#!/bin/sh\n', { mode: 0o755 })
  fs.writeFileSync(join(role, 'config/imac.env'), `IMAC_QUARTO_R=${join(role, 'R')}\n`)
  const config = { testingOrigin: 'https://testing.example.invalid', previewOrigin: 'https://preview.example.invalid', verifySeconds: 1,
    rollbackStartHold: { fromSha, candidateSha } }
  fs.writeFileSync(join(role, 'config/deploy.json'), JSON.stringify(config))
  const attempt = { sha: candidateSha, before: { sha: fromSha, dirty: false, scripts: INERT_HASHES }, phase: 'cutover',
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
  const before = { sha: h.fromSha, dirty: false, scripts: INERT_HASHES }
  const context = vm.createContext({ ...fs, join, dirname, resolve, createHash, execFileSync,
    role: h.role, repo: join(h.role, 'deploy.git'), checkout: h.checkout, lock: h.lock,
    configPath: join(h.role, 'config/deploy.json'), gitEnv: { ...process.env },
    zero: '0'.repeat(40), receiverPaths: ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs'],
    listeners: ['testing', 'preview', 'static', 'executor', 'voice'],
    KNOWN_LISTENERS: ['testing', 'preview', 'static', 'executor', 'voice'],
    rollingBack: false, stage: '', abortReason: undefined, logFd: undefined,
    process: { pid: process.pid, ppid: 1, env: {}, on() {}, stderr: { on() {} } },
    setInterval: () => 0, clearInterval() {}, console, URL,
  })
  vm.runInContext(functions, context)
  Object.assign(context, {
    emit: message => events.push(message), identity: () => 'test identity', alive: () => false,
    stdin: async () => [[h.fromSha, h.candidateSha, 'refs/heads/main']],
    snapshot: () => before,
    // This suite controls admission/build/health to exercise rollback. The
    // teaching guard is exercised through real receive-pack in deployment _utils.
    checkTeaching: async () => events.push('teaching-boundary'),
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
  if (!h.config.heldSourceRecovery) {
    for (const name of context.listeners) fs.writeFileSync(join(h.role, 'run', `${name}.child.pid`), '123')
  }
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

function heldRecovery(h) {
  h.attempt.phase = 'rollback-start-held'
  h.attempt.before.files = {}
  h.attempt.rollbackStart = { attempted: false, checkoutSha: h.fromSha, stopCommandExit: 0 }
  h.attempt.oldPids = { testing: 101, preview: 102, static: 103, executor: 104, voice: 105 }
  fs.writeFileSync(h.lock, JSON.stringify(h.attempt))
  fs.mkdirSync(join(h.role, 'recovery/reviewed'), { recursive: true, mode: 0o700 })
  h.config.heldSourceRecovery = {
    attemptSha256: createHash('sha256').update(fs.readFileSync(h.lock)).digest('hex'),
    retainAt: 'recovery/reviewed/prior-held-attempt.json',
  }
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify(h.config))
  return fs.readFileSync(h.lock, 'utf8')
}

test('held recovery receive retains exact prior attempt and follows normal candidate build/verify/post without old start', async t => {
  const h = fixture(t, false), original = heldRecovery(h), c = controls(h)
  t.after(() => c.close())
  c.context.stoppedRole = () => c.events.push('prove-stopped')
  assert.deepEqual(fs.readdirSync(join(h.role, 'run')), ['deploy.json'], 'stopped role has no pidfiles')
  await c.context.pre()
  assert.equal(fs.readFileSync(join(h.role, h.config.heldSourceRecovery.retainAt), 'utf8'), original)
  assert.equal(c.events.includes('verify-before'), false, 'stopped old source is never restarted or required healthy')
  assert.equal(c.events.filter(x => x === 'start candidate role').length, 1)
  assert.equal(c.events.includes('verify-running'), true)
  assert.equal(c.events.includes('rollback start'), false)
  const verified = JSON.parse(fs.readFileSync(h.lock))
  assert.equal(verified.phase, 'verified')
  assert.equal(verified.recoveryOf.attemptSha256, h.config.heldSourceRecovery.attemptSha256)
  assert.deepEqual(verified.oldPids, h.attempt.oldPids)
  git(join(h.role, 'deploy.git'), 'update-ref', 'refs/heads/main', h.candidateSha)
  assert.equal(command(h, 'post').status, 0)
  assert.equal(fs.existsSync(h.lock), false)
  assert.equal(fs.readFileSync(join(h.role, h.config.heldSourceRecovery.retainAt), 'utf8'), original)
})

test('held recovery refuses stale hashes, live processes and repeated claims without changing held evidence', async t => {
  for (const failure of ['hash', 'live', 'occupied', 'repeated']) {
    const h = fixture(t, false), original = heldRecovery(h), c = controls(h)
    c.context.stoppedRole = () => { if (failure === 'occupied') throw new Error('writer remains') }
    if (failure === 'hash') {
      h.config.heldSourceRecovery.attemptSha256 = 'f'.repeat(64)
      fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify(h.config))
    }
    if (failure === 'live') c.context.alive = () => true
    if (failure === 'repeated') fs.writeFileSync(join(h.role, h.config.heldSourceRecovery.retainAt), original)
    try {
      await assert.rejects(c.context.pre())
      assert.equal(fs.readFileSync(h.lock, 'utf8'), original)
      assert.equal(c.events.includes('start candidate role'), false)
    } finally { c.close() }
  }
})

test('held recovery preparation failure restores held attempt; cutover failure retains new hold and prior evidence', async t => {
  for (const atCutover of [false, true]) {
    const h = fixture(t, false), original = heldRecovery(h), c = controls(h, { failCandidate: atCutover })
    c.context.stoppedRole = () => {}
    if (!atCutover) {
      const run = c.context.run
      c.context.run = async (...args) => {
        if (args[0] === 'type and client build') throw new Error('build failure')
        return run(...args)
      }
    }
    try {
      await assert.rejects(c.context.pre(), atCutover ? /ROLLBACK START HELD/ : /build failure/)
      const held = JSON.parse(fs.readFileSync(h.lock))
      assert.equal(held.phase, 'rollback-start-held')
      if (!atCutover) assert.equal(fs.readFileSync(h.lock, 'utf8'), JSON.stringify(JSON.parse(original), null, 2) + '\n')
      assert.equal(fs.readFileSync(join(h.role, h.config.heldSourceRecovery.retainAt), 'utf8'), original)
      assert.equal(c.events.includes('rollback start'), false)
    } finally { c.close() }
  }
})

test('previewYamlFacts reads the entry and broker declaration as text, with no yaml package', t => {
  const h = fixture(t), c = controls(h)
  t.after(() => c.close())
  const facts = text => c.context.previewYamlFacts(text)
  assert.deepEqual({ ...facts('serverEntry: classroom\n') }, { serverEntry: 'classroom', brokerDeclared: false })
  assert.deepEqual({ ...facts('serverEntry: "classroom"\nbroker:\n  url: nats://127.0.0.1:4224\n') }, { serverEntry: 'classroom', brokerDeclared: true })
  assert.deepEqual({ ...facts('broker: {}\n') }, { serverEntry: null, brokerDeclared: true }, 'a flow mapping declares a broker')
  assert.deepEqual({ ...facts('broker:\nother:\n  x: 1\n') }, { serverEntry: null, brokerDeclared: false }, 'a bare broker key before another section declares nothing')
  assert.deepEqual({ ...facts('name: preview\n') }, { serverEntry: null, brokerDeclared: false })
})

test('verifyPlan scopes verification to the declared listener subset', t => {
  const h = fixture(t), c = controls(h)
  t.after(() => c.close())
  const all = c.context.verifyPlan({ testingOrigin: 'https://testing.example.invalid', previewOrigin: 'https://preview.example.invalid' })
  assert.deepEqual([...all.origins], ['http://127.0.0.1:5176', 'https://testing.example.invalid', 'http://127.0.0.1:5179', 'https://preview.example.invalid'])
  assert.deepEqual([all.executor, all.voice, all.assets], [true, true, true])
  const previewOnly = c.context.verifyPlan({ listeners: ['preview'], previewOrigin: 'https://preview.example.invalid' })
  assert.deepEqual([...previewOnly.origins], ['http://127.0.0.1:5179', 'https://preview.example.invalid'])
  assert.deepEqual([previewOnly.executor, previewOnly.voice, previewOnly.assets], [false, false, false])
  const testingOnly = c.context.verifyPlan({ listeners: ['testing', 'static', 'executor', 'voice'], testingOrigin: 'https://testing.example.invalid' })
  assert.deepEqual([...testingOnly.origins], ['http://127.0.0.1:5176', 'https://testing.example.invalid'])
  assert.deepEqual([testingOnly.executor, testingOnly.voice, testingOnly.assets], [true, true, true])
})

test('loadConfig reads the listener set from imac.env and requires only its origins', t => {
  const h = fixture(t), c = controls(h)
  t.after(() => c.close())
  fs.writeFileSync(join(h.role, 'config/imac.env'), `IMAC_QUARTO_R=${join(h.role, 'R')}\nIMAC_ROLE_LISTENERS=preview\n`)
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify({ previewOrigin: 'https://preview.example.invalid', verifySeconds: 1 }))
  assert.deepEqual(c.context.loadConfig().listeners, ['preview'], 'a preview-only root needs no testing origin')
  assert.deepEqual(c.context.declaredListeners(), ['preview'])
  assert.ok(c.context.inputFiles().every(path => !path.includes('imac-testing')), 'a preview-only root pins no testing deployment yaml')
  fs.writeFileSync(join(h.role, 'config/imac.env'), `IMAC_QUARTO_R=${join(h.role, 'R')}\nIMAC_ROLE_LISTENERS=preview bogus\n`)
  assert.throws(() => c.context.loadConfig(), /IMAC_ROLE_LISTENERS/, 'an unknown listener is refused naming the declaration')
})

test('interrupted held preparation recovers the retained stopped attempt without clearing it', async t => {
  const h = fixture(t, false), original = heldRecovery(h), c = controls(h)
  t.after(() => c.close())
  c.context.stoppedRole = () => c.events.push('prove-stopped')
  const recoveryOf = c.context.claimHeldSourceRecovery(h.candidateSha)
  fs.writeFileSync(h.lock, JSON.stringify({ ...h.attempt, phase: 'preparing', recoveryOf }))
  await c.context.recover()
  assert.deepEqual(JSON.parse(fs.readFileSync(h.lock)), JSON.parse(original))
  assert.equal(c.events.includes('verify-running'), false)
  assert.equal(c.events.includes('rollback start'), false)
  assert.equal(fs.readFileSync(join(h.role, h.config.heldSourceRecovery.retainAt), 'utf8'), original)
})

test('a dead worktree entry is pruned; a live one is named with its branch and lock state', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tlda-attached-worktrees-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const checkout = join(dir, 'checkout')
  fs.mkdirSync(checkout)
  git(checkout, 'init', '-b', 'main')
  git(checkout, 'config', 'user.email', 'test@example.invalid')
  git(checkout, 'config', 'user.name', 'Attached worktrees test')
  fs.writeFileSync(join(checkout, 'a.txt'), 'a\n')
  git(checkout, 'add', '.')
  git(checkout, 'commit', '-m', 'seed')
  const context = vm.createContext({ ...fs, join, execFileSync, gitEnv: { ...process.env } })
  vm.runInContext(functions, context)
  assert.deepEqual(JSON.parse(JSON.stringify(context.attachedWorktrees(checkout))), [], 'a checkout with no worktrees has none to name')
  const dead = join(dir, 'dead')
  git(checkout, 'worktree', 'add', '-b', 'dead', dead)
  fs.rmSync(dead, { recursive: true, force: true })
  assert.deepEqual(JSON.parse(JSON.stringify(context.attachedWorktrees(checkout))), [], 'an entry whose directory is gone does not block a deploy')
  const review = join(dir, 'review')
  git(checkout, 'worktree', 'add', '-b', 'review', review)
  git(checkout, 'worktree', 'lock', '--reason', 'reviewing', review)
  assert.deepEqual(JSON.parse(JSON.stringify(context.attachedWorktrees(checkout))), [{ path: review, branch: 'review', locked: 'reviewing' }])
})

test('a deploy refuses before the clone while a live worktree is registered to the checkout', async t => {
  const h = fixture(t, false), c = controls(h)
  t.after(() => c.close())
  const review = join(h.role, 'review')
  git(h.checkout, 'worktree', 'add', '-b', 'review', review)
  await assert.rejects(c.context.pre(), new RegExp(`worktree\\(s\\) registered to it.*${review.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(branch review, not locked\\)`))
  assert.equal(c.events.includes('clone candidate'), false, 'the deploy refused before cloning the candidate')
  assert.equal(c.events.includes('stop role'), false, 'nothing was stopped')
  assert.equal(fs.existsSync(review), true, 'the worktree is untouched')
})

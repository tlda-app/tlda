import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import ts from 'typescript'

// Rehearsal of the iMac role's forced older-sha push, on a synthetic repository
// in a temporary directory. Layer A runs the coordinator's unchanged function
// bodies in a vm with verification and build steps replaced; Layer B drives real
// `git push --force` and `git pack-objects | git index-pack` between scratch
// repositories. It checks the coordinator's state transitions. It does not show
// that old code boots on the live role, nor that the real role scripts, ports
// or HTTPS verification work. `install` IS rehearsed for real below (the
// second-root test runs the actual install subprocess from its documented
// seed); a first-root install over a live legacy role is not.
// Limits: `pre()` is never run inside a real receive-pack quarantine environment, and a ref abort
// with no hold pin (an unheld ref-abort) is not rehearsed; only the held one is.
// The scratch role's role-stop.sh/role-start.sh are inert markers; the real ones
// hardcode ~/apps/tlda and pkill globally, and are never run here.

const script = new URL('./role-deploy.mjs', import.meta.url)
const source = fs.readFileSync(script, 'utf8')
const functionsFrom = text => {
  const parsed = ts.createSourceFile('role-deploy.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  return parsed.statements.filter(node => ts.isFunctionDeclaration(node) && node.name.text !== 'install')
    .map(node => node.getText(parsed)).join('\n')
}
const functions = functionsFrom(source)
// The receiver as it was before the overlay retirement, read from this
// repository's own history: the parent of the commit that removed the
// overlay requirement. The migration rehearsal below runs a deploy under
// that installed code, because the old receiver is what coordinates the
// first post-retirement deploy on the real role.
function preRetirementSource() {
  const root = resolve(dirname(script.pathname), '../..')
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const hit = git('log', '-1', '--format=%H', '-S', 'receiverOverlay requires an explicit name', '--', 'scripts/imac-role/role-deploy.mjs').trim()
  assert.ok(hit, 'the commit that retired the overlay is in this checkout history (a full-history checkout is required)')
  const text = git('show', `${hit}^:scripts/imac-role/role-deploy.mjs`)
  assert.ok(text.includes('function overlay('), 'the parent of the retirement commit carries the overlay receiver')
  return text
}
const receiverPaths = ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs']
const listeners = ['testing', 'preview', 'static', 'executor', 'voice']

// Inert command markers standing for the role scripts. The seed carries them as
// the candidate's scripts and the scratch role has the same bytes installed, so
// a deploy that installs them changes nothing; a test that wants a change makes
// a commit that differs.
const INERT = {
  'role-apply-preview-config.sh': '# inert\n',
  // The broker drain gate: refuses while a marker file says the broker holds something.
  'role-broker-drain.sh': 'printf "drain\\n" >> "$TASK_TEST_ACTIONS"\n[ -e "$TASK_TEST_ACTIONS.held" ] && exit 1\nexit 0\n',
  'role-deploy.mjs': '// inert\n',
  'role-ports.sh': '# inert\n',
  'role-serve.sh': '# inert\n',
  'role-start.sh': 'printf "start\\n" >> "$TASK_TEST_ACTIONS"\nexit 0\n',
  'role-status.sh': '# inert\n',
  'role-stop.sh': 'printf "stop%s\\n" "${1:+ $1}" >> "$TASK_TEST_ACTIONS"\nexit 0\n',
}
const scriptFiles = (overrides = {}) => Object.fromEntries(Object.entries({ ...INERT, ...overrides }).map(([name, text]) => [`scripts/imac-role/${name}`, text]))

const isolatedEnv = root => ({ PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'),
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function hashTree(dir) {
  const out = {}
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else out[relative(dir, path)] = sha256(fs.readFileSync(path))
    }
  }
  walk(dir)
  return out
}
// Everything under the scratch container except the three trees tests write on
// purpose. HOME and TMPDIR point into the container, so a stray write by a child
// process lands here and fails the assertion.
function strays(h) {
  const found = []
  const walk = (current, top) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      const rel = relative(h.root, path)
      if (top && ['role', 'seed', 'client', 'gitconfig'].includes(rel)) continue
      if (entry.isDirectory()) walk(path, false)
      else found.push(rel)
    }
  }
  walk(h.root, true)
  return found.sort()
}
const exposure = h => ({ bin: hashTree(join(h.role, 'bin')), config: hashTree(join(h.role, 'config')) })

function fixture(t, { pin, brokerAtC = false, legacyConfig = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tlda-rollback-rehearsal-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = isolatedEnv(root)
  for (const dir of ['role', 'home', 'tmp', 'client']) fs.mkdirSync(join(root, dir))
  fs.writeFileSync(join(root, 'gitconfig'), '[user]\n\tname = Rehearsal\n\temail = rehearsal@example.invalid\n[init]\n\tdefaultBranch = main\n')
  const git = (path, ...args) => execFileSync('git', ['-C', path, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const role = join(root, 'role'), seed = join(root, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '-b', 'main')
  const receiver = (value, far, markers = true) => [`export const value = ${value}${markers ? ' // TLDA_PREVIEW_COPY_HOST peerCheckFor' : ''}`,
    ...Array.from({ length: 10 }, (_, i) => `// filler ${i + 2}`), `// far ${far}`].join('\n') + '\n'
  const write = (path, text) => { fs.mkdirSync(dirname(join(seed, path)), { recursive: true }); fs.writeFileSync(join(seed, path), text) }
  const commit = (name, files) => {
    for (const [path, text] of Object.entries(files)) write(path, text)
    git(seed, 'add', '.')
    git(seed, 'commit', '-m', name)
    return git(seed, 'rev-parse', 'HEAD')
  }
  write('.gitignore', 'dist/\nserver/build-info.json\n')
  // X2 predates the loopback receiver support: its receiver files carry no loopback markers.
  const X2 = commit('x2', { ...Object.fromEntries(receiverPaths.map(path => [path, receiver(1, 0, false)])), ...scriptFiles() })
  const X = commit('x', Object.fromEntries(receiverPaths.map(path => [path, receiver(1, 1)])))
  for (const path of receiverPaths) write(path, receiver(2, 1))
  const patch = git(seed, 'diff', '--binary') + '\n'
  for (const path of receiverPaths) write(path, receiver(1, 1))
  const W = commit('w: trailing whitespace', { 'notes.txt': 'trailing   \n' })
  const B = commit('b', { 'notes.txt': 'clean\n', 'b.txt': 'b\n' })
  // C carries the receiver change committed (the overlay bytes landed), so a
  // deploy from the legacy overlaid checkout at B can retire the overlay.
  // With brokerAtC, C is also a broker release: it ships the broker's config example.
  const C = commit('c', { 'c.txt': 'c\n', ...Object.fromEntries(receiverPaths.map(path => [path, receiver(2, 1)])),
    ...(brokerAtC ? { 'config/examples/nats-server.conf': 'listen: 127.0.0.1:@PORT@\n' } : {}) })
  const repo = join(role, 'deploy.git'), checkout = join(role, 'checkout')
  execFileSync('git', ['clone', '--bare', '--local', seed, repo], { env, stdio: 'pipe' })
  git(repo, 'update-ref', 'refs/heads/main', B)
  fs.mkdirSync(join(repo, 'deploy-logs'), { recursive: true })
  execFileSync('git', ['clone', '--local', seed, checkout], { env, stdio: 'pipe' })
  git(checkout, 'checkout', '-B', 'main', B)
  for (const dir of ['bin', 'config/overlays', 'config/deployments/imac-testing', 'config/deployments/imac-preview', 'run']) fs.mkdirSync(join(role, dir), { recursive: true })
  fs.writeFileSync(join(role, 'config/overlays/receiver.patch'), patch)
  git(checkout, 'apply', join(role, 'config/overlays/receiver.patch'))
  // Inert command markers, never the real role scripts.
  for (const [name, text] of Object.entries(INERT)) fs.writeFileSync(join(role, 'bin', name), text)
  fs.writeFileSync(join(role, 'R'), '#!/bin/sh\n', { mode: 0o755 })
  fs.writeFileSync(join(role, 'config/imac.env'), `IMAC_QUARTO_R=${join(role, 'R')}\n`)
  // Some sandboxes refuse to create files with a .key suffix. The coordinator hashes this input, so
  // when it cannot exist the vm's readFileSync returns an empty buffer for exactly that path (see
  // controls); the coordinator's source is never edited, and the real read is used whenever the
  // file can be created.
  let keyFile = true
  try { fs.writeFileSync(join(role, 'config/deepgram.key'), '') } catch (error) { if (error.code !== 'EPERM') throw error; keyFile = false }
  for (const name of ['imac-testing', 'imac-preview']) for (const file of ['server.yaml', 'daemon.yaml']) fs.writeFileSync(join(role, 'config/deployments', name, file), `scratch: ${name}/${file}\n`)
  const config = { testingOrigin: 'https://testing.example.invalid', previewOrigin: 'https://preview.example.invalid', verifySeconds: 1 }
  // The pre-retirement role's config: the overlay pin the old receiver requires.
  if (legacyConfig) config.receiverOverlay = { name: 'receiver', file: 'config/overlays/receiver.patch', sha256: sha256(patch) }
  if (pin) config.rollbackStartHold = pin(C, X)
  fs.writeFileSync(join(role, 'config/deploy.json'), JSON.stringify(config))
  for (const name of listeners) fs.writeFileSync(join(role, 'run', `${name}.child.pid`), '123')
  const h = { root, role, seed, repo, checkout, patch, shas: { X2, X, W, B, C }, env, git, config, actions: join(role, 'actions'), guarded: [], keyFile, t }
  stamp(h, B)
  fs.mkdirSync(join(checkout, 'dist'), { recursive: true })
  fs.writeFileSync(join(checkout, 'dist/index.html'), 'built control')
  return h
}
// The legacy before state: the stamp the retired overlay receiver wrote.
function stamp(h, sha) {
  fs.writeFileSync(join(h.checkout, 'server/build-info.json'), JSON.stringify({ gitSha: sha, sha, ref: 'main', branch: 'main', dirty: true,
    receiverOverlay: { name: 'receiver', sha256: sha256(h.patch) }, checkoutPath: h.checkout, builtAt: '2026-01-01T00:00:00.000Z' }))
}

// The coordinator's real function bodies run in a vm. Every write, every
// command and every git path is confined to the scratch container; the build
// steps, verifyOnce and verify are replaced; `run` executes only git, the
// scratch inert role scripts and `node --check` on scratch files.
function controls(h, from, to, { failCandidate = false, corruptStaged = null, driftDuringStop = null, failWriterStop = null, sourceText = null } = {}) {
  const events = []
  const inside = path => { const full = resolve(String(path)); return full === h.root || full.startsWith(h.root + sep) }
  const need = (what, path) => { if (!inside(path)) throw new Error(`containment: ${what} outside the scratch container: ${path}`); return path }
  const writes = ['writeFileSync', 'mkdirSync', 'rmSync', 'copyFileSync', 'renameSync']
  const guardedFs = Object.fromEntries(writes.map(name => [name, (...args) => {
    need(name, args[0])
    if (name === 'copyFileSync' || name === 'renameSync') need(name, args[1])
    h.guarded.push(`${name} ${relative(h.root, resolve(String(args[0])))}`)
    return fs[name](...args)
  }]))
  // A copy that lands bytes other than the source's: the failure the staged hash check exists for.
  if (corruptStaged) {
    const copy = guardedFs.copyFileSync
    let corrupted = false
    guardedFs.copyFileSync = (from, to, ...rest) => {
      copy(from, to, ...rest)
      if (!corrupted && String(to).endsWith(`${corruptStaged}.deploy-staging`)) { corrupted = true; fs.appendFileSync(to, '# corrupted in transit\n') }
    }
  }
  guardedFs.openSync = (path, flags = 'r', ...rest) => { if (/[wax+]/.test(String(flags))) need('openSync', path); return fs.openSync(path, flags, ...rest) }
  const execGuarded = (command, args = [], options = {}) => {
    h.guarded.push(`exec ${command} ${args.join(' ').slice(0, 120)}`)
    if (command === 'git') {
      const rooted = args.flatMap((arg, i) => ['-C', '--git-dir'].includes(arg) ? [args[i + 1]] : [])
      if (rooted.length) rooted.forEach(path => need('git', path))
      else if (!args.some(arg => inside(arg))) throw new Error(`containment: git without a scratch path: ${args.join(' ')}`)
    } else if (command === 'sh') need('sh', args[0])
    else if (command === process.execPath) need('node', args[args.length - 1])
    else throw new Error(`containment: refusing to execute ${command}`)
    return execFileSync(command, args, { ...options, env: { ...h.env, TASK_TEST_ACTIONS: h.actions } })
  }
  // The fs-layer substitute for a deepgram.key that could not be created: exactly that path reads as
  // empty, every other path reads for real, so the coordinator's function bodies stay byte-identical.
  const keyPath = join(h.role, 'config/deepgram.key')
  let diagnosed = false
  const readFileSync = (path, ...rest) => {
    if (!h.keyFile && path === keyPath) {
      if (!diagnosed) { diagnosed = true; h.t.diagnostic('deepgram.key could not be created; read substituted') }
      return Buffer.alloc(0)
    }
    return fs.readFileSync(path, ...rest)
  }
  const context = vm.createContext({ ...fs, ...guardedFs, readFileSync, join, dirname, resolve, createHash, execFileSync: execGuarded,
    role: h.role, repo: h.repo, checkout: h.checkout, lock: join(h.role, 'run/deploy.json'),
    configPath: join(h.role, 'config/deploy.json'), gitEnv: { ...h.env },
    zero: '0'.repeat(40), receiverPaths, listeners, KNOWN_LISTENERS: listeners,
    rollingBack: false, stage: '', abortReason: undefined, logFd: undefined, childGroups: new Set(), recentOutput: '',
    process: { pid: process.pid, ppid: 1, env: {}, on() {}, stderr: { on() {} }, argv: [] },
    setInterval: () => 0, clearInterval() {}, console, URL,
  })
  vm.runInContext(sourceText ? functionsFrom(sourceText) : functions, context)
  Object.assign(context, {
    // Rollback controls keep admission inert; deployment _utils exercises the
    // actual teaching evaluator and receiver through real Git pushes.
    checkTeaching: async () => events.push('teaching-boundary'),
    emit: message => events.push(message), identity: () => 'test identity', alive: () => false,
    stdin: async () => [[from, to, 'refs/heads/main']],
    verifyOnce: async () => events.push('verify-before'),
    verify: async (sha, cfg, requireNew = false, dirty = false) => events.push(`verify ${sha.slice(0, 7)} newProcesses=${requireNew} dirty=${dirty}`),
    startChild: () => ({ stdin: { end() {} }, stdout: { pipe() {} }, result: Promise.resolve() }),
    run: async (name, executable, args) => {
      context.stage = name
      events.push(name)
      if (name === 'start candidate role' && failCandidate) throw new Error('candidate control failed')
      if (executable === 'git') execGuarded('git', args, { stdio: 'pipe' })
      else if (executable === 'sh') {
        execGuarded('sh', args, { stdio: 'pipe' })
        if (name === failWriterStop) throw new Error('writer-stop control failed')
        // Someone edits an installed script while the role is being stopped.
        if (driftDuringStop && name === 'stop role and release ports') fs.appendFileSync(join(h.role, 'bin', driftDuringStop), '# edited by hand\n')
      }
      else if (executable === process.execPath && args[0] === '--check') execGuarded(process.execPath, args, { stdio: 'pipe' })
      else if (name === 'type and client build') {
        fs.mkdirSync(join(context.attempt.candidate, 'dist'))
        fs.writeFileSync(join(context.attempt.candidate, 'dist/index.html'), 'built control')
      }
      // pnpm install/rebuild/patch-package/lint:guards, chmod and the native probe are not run.
    },
  })
  return { context, events, close() { if (context.logFd !== undefined) { fs.closeSync(context.logFd); context.logFd = undefined } } }
}

function cli(h, mode, from, to, ...args) {
  return spawnSync(process.execPath, [script.pathname, mode, h.role, ...args], {
    encoding: 'utf8', timeout: 20000, env: { ...h.env, TASK_TEST_ACTIONS: h.actions }, input: `${from} ${to} refs/heads/main\n` })
}
const head = h => h.git(h.checkout, 'rev-parse', 'HEAD')
const actionsOf = h => fs.existsSync(h.actions) ? fs.readFileSync(h.actions, 'utf8') : ''
const lockPath = h => join(h.role, 'run/deploy.json')
const leftovers = h => fs.readdirSync(h.role).filter(name => name.startsWith('.deploy-') || name.startsWith('.previous-'))

async function receive(h, from, to, options) {
  const c = controls(h, from, to, options)
  try { await c.context.pre() } finally { c.close() }
  return c
}
// What the real receive does after the hook accepts: move the ref (forced if
// needed), then run post-receive.
function accept(h, from, to) {
  h.git(h.repo, 'update-ref', 'refs/heads/main', to)
  const post = cli(h, 'post', from, to)
  assert.equal(post.status, 0, post.stderr)
}
function assertState(h, sha) {
  assert.equal(head(h), sha)
  assert.equal(h.git(h.checkout, 'symbolic-ref', '--short', 'HEAD'), 'main')
  const info = JSON.parse(fs.readFileSync(join(h.checkout, 'server/build-info.json'), 'utf8'))
  assert.equal(info.gitSha, sha)
  assert.equal(info.dirty, false)
  assert.equal('receiverOverlay' in info, false)
  assert.equal(h.git(h.checkout, 'status', '--porcelain', '--untracked-files=all'), '', 'checkout is clean: no overlay was applied')
}
// The restored pre-retirement checkout keeps its overlaid files and legacy stamp.
function assertLegacyState(h, sha) {
  assert.equal(head(h), sha)
  assert.equal(h.git(h.checkout, 'symbolic-ref', '--short', 'HEAD'), 'main')
  const info = JSON.parse(fs.readFileSync(join(h.checkout, 'server/build-info.json'), 'utf8'))
  assert.equal(info.gitSha, sha)
  assert.equal(info.dirty, true)
  assert.equal(info.receiverOverlay.name, 'receiver')
  assert.equal(h.git(h.checkout, 'diff', '--binary', 'HEAD', '--', ...receiverPaths), h.patch.trim(), 'legacy receiver overlay intact')
}
async function contained(h, body) {
  const before = { exposure: exposure(h), strays: strays(h) }
  assert.deepEqual(before.strays, [])
  try { await body() } finally {
    assert.deepEqual(strays(h), [], 'nothing was written outside role, seed, client and the isolated HOME/TMPDIR')
    assert.deepEqual(exposure(h), before.exposure, 'bin/ and config/ are byte-identical: no exposure change')
  }
}

test('accept C, roll back to X and post, roll forward to C', async t => {
  const h = fixture(t)
  await contained(h, async () => {
    const { B, C, X } = h.shas
    // 1. accept C from B.
    const accepted = await receive(h, B, C)
    assert.deepEqual(accepted.events.filter(e => ['stop role and release ports', 'start candidate role'].includes(e)), ['stop role and release ports', 'start candidate role'])
    assert.match(accepted.events.find(e => e.startsWith('verify ')), new RegExp(`verify ${C.slice(0, 7)} newProcesses=true`))
    assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).phase, 'verified')
    assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).before.sha, B)
    accept(h, B, C)
    assert.equal(fs.existsSync(lockPath(h)), false)
    assert.deepEqual(leftovers(h), [])
    assertState(h, C)

    // 2. roll back to X: a forced older-sha update, C X refs/heads/main.
    const actionsBeforeRollback = actionsOf(h)
    const rolled = await receive(h, C, X)
    const lock = JSON.parse(fs.readFileSync(lockPath(h)))
    assert.equal(lock.before.sha, C)
    assert.equal(lock.sha, X)
    assert.equal(lock.phase, 'verified')
    assert.equal(lock.rollbackStartHold, null)
    assert.equal(actionsOf(h).slice(actionsBeforeRollback.length), 'stop\nstart\n')
    assert.deepEqual(rolled.events.filter(e => ['stop role and release ports', 'start candidate role'].includes(e)), ['stop role and release ports', 'start candidate role'])
    assert.equal(rolled.events.filter(e => e.startsWith('verify ')).length, 1)
    assert.match(rolled.events.find(e => e.startsWith('verify ')), new RegExp(`verify ${X.slice(0, 7)} newProcesses=true dirty=false`))
    assertState(h, X)
    assert.equal(leftovers(h).length, 1, 'the previous checkout (C) is held until post')
    accept(h, C, X)
    assert.equal(fs.existsSync(lockPath(h)), false)
    assert.deepEqual(leftovers(h), [])
    assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), X)
    assertState(h, X)

    // 3. roll forward to C again.
    await receive(h, X, C)
    assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).before.sha, X)
    accept(h, X, C)
    assert.deepEqual(leftovers(h), [])
    assertState(h, C)
  })
})

test('two roots: deploying and rolling back one leaves the other untouched', async t => {
  // Two independent fixtures are two independent roots: the testing-side root
  // declares every listener except preview; the Preview root declares only
  // preview. Each root's coordinator is containment-guarded to its own tree,
  // and every cross-root assertion below is byte-level.
  const hT = fixture(t)
  fs.appendFileSync(join(hT.role, 'config/imac.env'), 'IMAC_ROLE_LISTENERS=testing static executor voice\n')
  const hP = fixture(t)
  fs.appendFileSync(join(hP.role, 'config/imac.env'), 'IMAC_ROLE_LISTENERS=preview\n')
  const changedBytes = h => h.guarded.length

  // 1. Deploy the candidate to the Preview root alone.
  await receive(hP, hP.shas.B, hP.shas.C)
  accept(hP, hP.shas.B, hP.shas.C)
  assertState(hP, hP.shas.C)
  assert.equal(head(hT), hT.shas.B, 'the testing root still runs the revision it ran')
  assert.equal(actionsOf(hT), '', 'the testing root ran no stop or start')
  assert.equal(changedBytes(hT), 0, 'the testing root saw no write from the Preview deploy')
  assert.deepEqual(strays(hT), [])

  // 2. Deploy the candidate to the testing root, then roll it back, while the
  // Preview root keeps serving the candidate.
  const previewExposure = exposure(hP)
  const previewActions = actionsOf(hP)
  await receive(hT, hT.shas.B, hT.shas.C)
  accept(hT, hT.shas.B, hT.shas.C)
  assertState(hT, hT.shas.C)
  await receive(hT, hT.shas.C, hT.shas.X)
  accept(hT, hT.shas.C, hT.shas.X)
  assertState(hT, hT.shas.X)
  assert.equal(head(hP), hP.shas.C, 'the Preview root still serves the candidate revision')
  assert.equal(actionsOf(hP), previewActions, 'the Preview root did not stop or restart for the testing rollback')
  assert.deepEqual(exposure(hP), previewExposure, 'the Preview root\'s installed scripts and configuration are byte-identical')

  // 3. Each root loads only its own declared listener set.
  const cP = controls(hP, hP.shas.C, hP.shas.X)
  try {
    assert.deepEqual(cP.context.loadConfig().listeners, ['preview'])
    assert.ok(cP.context.inputFiles().every(path => !path.includes('imac-testing')), 'the Preview root pins no testing deployment')
    assert.ok(cP.context.inputFiles().every(path => !path.includes('deepgram')), 'the Preview root pins no voice secret it never uses')
  } finally { cP.close() }
  const cT = controls(hT, hT.shas.X, hT.shas.C)
  try {
    assert.deepEqual(cT.context.loadConfig().listeners, ['testing', 'static', 'executor', 'voice'])
    // The testing root DOES pin its own copy of the imac-preview deployment:
    // its server and watcher read it as the publication destination on every
    // build. Pinning bytes this root consumes does not recouple revisions —
    // the Preview root pins its own copy under its own pin.
    assert.ok(cT.context.inputFiles().some(path => path.includes('imac-preview')), 'the testing-side root pins the preview destination config it reads')
    assert.ok(cT.context.inputFiles().some(path => path.includes('deepgram')), 'the voice-owning root pins the voice secret')
  } finally { cT.close() }
})

test('second-root install: a Preview root installs from exactly its documented seed, then deploys and rolls back alone', async t => {
  // The D2 first-use proof: the REAL install command, run as a subprocess
  // against a scratch HOME, from only what the runbook seeds a Preview root
  // with — its own checkout and stamp, its preview deployment pair as the
  // untracked migration source, the current role scripts, a deploy.json
  // naming only its origin, and an imac.env declaring only `preview`.
  // No R, no voice secret, no testing deployment anywhere.
  const hT = fixture(t)
  const testingExposure = exposure(hT)
  const root2 = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'tlda-second-root-')))
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }))
  const env2 = isolatedEnv(root2)
  for (const dir of ['home', 'tmp']) fs.mkdirSync(join(root2, dir))
  fs.writeFileSync(join(root2, 'gitconfig'), '[user]\n\tname = Rehearsal\n\temail = rehearsal@example.invalid\n[init]\n\tdefaultBranch = main\n')
  const git2 = (path, ...args) => execFileSync('git', ['-C', path, ...args], { env: env2, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const roleP = join(root2, 'home/apps/tlda-preview')
  const checkoutP = join(roleP, 'checkout')
  fs.mkdirSync(join(roleP, 'bin'), { recursive: true })
  fs.mkdirSync(join(roleP, 'run'), { recursive: true })
  fs.mkdirSync(join(roleP, 'config'), { recursive: true })
  execFileSync('git', ['clone', '--local', hT.seed, checkoutP], { env: env2, stdio: 'pipe' })
  git2(checkoutP, 'checkout', '-B', 'main', hT.shas.B)
  // The operator-fetched main the bootstrap ref names carries the real
  // receiver bytes being installed; the seed's inert copy does not.
  fs.writeFileSync(join(checkoutP, 'scripts/imac-role/role-deploy.mjs'), source)
  git2(checkoutP, 'add', 'scripts/imac-role/role-deploy.mjs')
  git2(checkoutP, 'commit', '-m', 'operator-fetched main for bootstrap')
  const B2 = git2(checkoutP, 'rev-parse', 'HEAD')
  git2(checkoutP, 'update-ref', 'refs/deploy/bootstrap', B2)
  fs.mkdirSync(join(checkoutP, 'server'), { recursive: true })
  fs.writeFileSync(join(checkoutP, 'server/build-info.json'), JSON.stringify({ gitSha: B2, sha: B2, ref: 'main', branch: 'main', dirty: false, checkoutPath: checkoutP, builtAt: '2026-01-01T00:00:00.000Z' }))
  fs.mkdirSync(join(checkoutP, 'config/deployments/imac-preview'), { recursive: true })
  fs.writeFileSync(join(checkoutP, 'config/deployments/imac-preview/server.yaml'), 'serverEntry: classroom\n')
  fs.writeFileSync(join(checkoutP, 'config/deployments/imac-preview/daemon.yaml'), 'scratch: imac-preview/daemon.yaml\n')
  for (const name of ['role-start.sh', 'role-stop.sh', 'role-ports.sh']) fs.copyFileSync(join(dirname(script.pathname), name), join(roleP, 'bin', name))
  fs.writeFileSync(join(roleP, 'config/deploy.json'), JSON.stringify({ previewOrigin: 'https://preview.example.invalid', verifySeconds: 1 }))
  fs.writeFileSync(join(roleP, 'config/imac.env'), 'IMAC_ROLE_LISTENERS=preview\n')
  // No pidfiles: this root has never started, and its first deploy must not
  // be made to invent one. (Seeding a dummy pid here is what hid the
  // old-pid capture's intolerance of a never-started root.)
  const installAt = role => spawnSync(process.execPath, [script.pathname, 'install', role], { encoding: 'utf8', timeout: 60_000, env: env2 })

  // Negative control first: a non-canonical root is refused by name.
  const refused = installAt(join(root2, 'home/apps/elsewhere'))
  assert.notEqual(refused.status, 0)
  assert.match(refused.stdout + refused.stderr, /installation requires a canonical role root/)

  const installed = installAt(roleP)
  assert.equal(installed.status, 0, installed.stdout + installed.stderr)
  assert.match(installed.stdout + installed.stderr, /installed guarded remote/)
  const repoP = join(roleP, 'deploy.git')
  assert.deepEqual(git2(repoP, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean), ['refs/deploy/base'], 'main is absent so the first push runs the hook')
  assert.equal(git2(repoP, 'rev-parse', 'refs/deploy/base'), B2)
  for (const hook of ['pre-receive', 'post-receive', 'reference-transaction']) assert.ok(fs.existsSync(join(repoP, 'hooks', hook)), `${hook} installed`)
  assert.equal(fs.readFileSync(join(roleP, 'config/deployments/imac-preview/server.yaml'), 'utf8'), 'serverEntry: classroom\n', 'the preview deployment was copied into deployment-owned storage')
  assert.equal(fs.existsSync(join(roleP, 'config/deployments/imac-testing')), false, 'no testing deployment was created or required')
  assert.equal(fs.readFileSync(join(roleP, 'bin/role-deploy.mjs'), 'utf8'), source, 'the installed receiver is the fetched main\'s bytes')

  // First deploy and an independent rollback on the installed root, through
  // the same harness controls as every other rehearsal here. Install above
  // ran with the real scripts, as documented; the deploy rehearsal now
  // swaps in the harness's inert markers, because this harness never runs
  // the real role scripts (they act on machine-wide ports).
  for (const [name, text] of Object.entries(INERT)) fs.writeFileSync(join(roleP, 'bin', name), text)
  const hP = { root: root2, role: roleP, repo: repoP, checkout: checkoutP, seed: hT.seed, env: env2, git: git2, actions: join(roleP, 'actions'), guarded: [], keyFile: true, t, shas: hT.shas, config: { previewOrigin: 'https://preview.example.invalid', verifySeconds: 1 } }
  const first = await receive(hP, B2, hT.shas.C)
  assert.equal(first.events.includes('verify-before'), false, 'a never-started root has no serving state for preflight to verify, and none is demanded')
  accept(hP, B2, hT.shas.C)
  assertState(hP, hT.shas.C)
  await receive(hP, hT.shas.C, hT.shas.X)
  accept(hP, hT.shas.C, hT.shas.X)
  assertState(hP, hT.shas.X)
  assert.equal(head(hT), hT.shas.B, 'the testing root still runs its own revision')
  assert.equal(actionsOf(hT), '', 'the testing root ran no stop or start')
  assert.deepEqual(exposure(hT), testingExposure, 'the testing root\'s scripts and configuration are byte-identical')
})

test('refuses a target without loopback receiver support and a target with a whitespace error, before stopping anything', async t => {
  const h = fixture(t)
  const { B, C, X2, W } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    const actionsBefore = actionsOf(h), stampBefore = fs.readFileSync(join(h.checkout, 'server/build-info.json'), 'utf8')
    for (const [name, target, message] of [
      ['receiver lacks loopback support', X2, /candidate receiver lacks required loopback support/],
      ['whitespace error present in the target but fixed in C', W, /diff --check/],
    ]) {
      const c = controls(h, C, target)
      try {
        await assert.rejects(c.context.pre(), message, name)
        assert.equal(c.events.includes('stop role and release ports'), false, `${name}: nothing stopped`)
        assert.equal(c.events.includes('start candidate role'), false)
      } finally { c.close() }
      assert.equal(actionsOf(h), actionsBefore)
      assert.equal(fs.existsSync(lockPath(h)), false, `${name}: lock released`)
      assert.deepEqual(leftovers(h), [], `${name}: candidate removed`)
      assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), C)
      assert.equal(fs.readFileSync(join(h.checkout, 'server/build-info.json'), 'utf8'), stampBefore)
      assertState(h, C)
    }
  })
})

test('a deploy.json still naming the retired receiverOverlay is refused at load, before anything is prepared', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify({ ...h.config,
    receiverOverlay: { name: 'receiver', file: 'config/overlays/receiver.patch', sha256: sha256(h.patch) } }))
  const actionsBefore = actionsOf(h)
  const c = controls(h, B, C)
  try {
    await assert.rejects(c.context.pre(), /receiverOverlay is retired/)
    assert.equal(c.events.includes('clone candidate'), false)
    assert.equal(c.events.includes('stop role and release ports'), false)
  } finally { c.close() }
  assert.equal(actionsOf(h), actionsBefore)
  assert.equal(fs.existsSync(lockPath(h)), false)
  assert.deepEqual(leftovers(h), [])
  assertLegacyState(h, B)
})

test('a canonical checkout dirty beyond the exact legacy overlay is refused, before anything is stopped', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  // A modified file outside the overlay's two paths: no longer the legacy shape.
  fs.appendFileSync(join(h.checkout, 'b.txt'), 'hand edit\n')
  const actionsBefore = actionsOf(h)
  const c = controls(h, B, C)
  try {
    await assert.rejects(c.context.pre(), /canonical checkout has unreviewed changes/)
    assert.equal(c.events.includes('stop role and release ports'), false)
    assert.equal(c.events.includes('start candidate role'), false)
  } finally { c.close() }
  assert.equal(actionsOf(h), actionsBefore)
  assert.equal(fs.existsSync(lockPath(h)), false)
  assert.deepEqual(leftovers(h), [])
})

test('legacy overlay bytes that differ from the candidate receiver files are refused before the stop', async t => {
  const h = fixture(t)
  const { B } = h.shas
  // A candidate whose committed receiver files are not the overlay bytes.
  for (const path of receiverPaths) fs.writeFileSync(join(h.seed, path), fs.readFileSync(join(h.seed, path), 'utf8').replace('value = 2', 'value = 3'))
  h.git(h.seed, 'add', '.')
  h.git(h.seed, 'commit', '-m', 'different receiver bytes')
  const D = h.git(h.seed, 'rev-parse', 'HEAD')
  fetchInto(h, D)
  const actionsBefore = actionsOf(h)
  const c = controls(h, B, D)
  try {
    await assert.rejects(c.context.pre(), /candidate .* differs from the overlaid checkout copy/)
    assert.equal(c.events.includes('stop role and release ports'), false)
    assert.equal(c.events.includes('start candidate role'), false)
  } finally { c.close() }
  assert.equal(actionsOf(h), actionsBefore)
  assert.equal(fs.existsSync(lockPath(h)), false)
  assert.deepEqual(leftovers(h), [])
  assertLegacyState(h, B)
})

// The migration the retirement actually takes on the role: the OLD installed
// receiver coordinates the first deploy (it can only apply its overlay to a
// candidate without the loopback change in source), that candidate installs
// the new receiver, the operator removes receiverOverlay from deploy.json,
// and the new receiver then deploys the loopback source over the legacy
// checkout. A is B plus the new receiver as its role script; D is A plus the
// loopback receiver bytes committed.
function migrationCommits(h) {
  h.git(h.seed, 'checkout', '-b', 'migration', h.shas.B)
  for (const [path, text] of Object.entries(scriptFiles({ 'role-deploy.mjs': source }))) fs.writeFileSync(join(h.seed, path), text)
  h.git(h.seed, 'add', '.')
  h.git(h.seed, 'commit', '-m', 'new receiver, receiver files unchanged')
  const A = h.git(h.seed, 'rev-parse', 'HEAD')
  for (const path of receiverPaths) fs.writeFileSync(join(h.seed, path), fs.readFileSync(join(h.seed, path), 'utf8').replace('value = 1', 'value = 2'))
  h.git(h.seed, 'add', '.')
  h.git(h.seed, 'commit', '-m', 'loopback receiver in source')
  const D = h.git(h.seed, 'rev-parse', 'HEAD')
  h.git(h.seed, 'branch', '-f', 'main', D)
  fetchInto(h, D)
  return { A, D }
}

test('migration: the old installed receiver deploys the new receiver, then the new receiver retires the overlay', async t => {
  const h = fixture(t, { legacyConfig: true })
  const { B } = h.shas
  const old = preRetirementSource()
  const { A, D } = migrationCommits(h)
  assertLegacyState(h, B)
  // Step 1: old receiver code coordinates the deploy and applies its overlay.
  const step1 = await receive(h, B, A, { sourceText: old })
  assert.ok(step1.events.includes('apply named receiver overlay'), 'the old receiver applied the overlay to the receiver-only candidate')
  assert.equal(sha256(fs.readFileSync(join(h.role, 'bin/role-deploy.mjs'))), sha256(source), 'that deploy installed the new receiver script')
  accept(h, B, A)
  assertLegacyState(h, A)
  // The operator config step between the two deploys.
  const cfgPath = join(h.role, 'config/deploy.json')
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  delete cfg.receiverOverlay
  fs.writeFileSync(cfgPath, JSON.stringify(cfg))
  // Step 2: the new receiver deploys the loopback source over the legacy checkout.
  const step2 = await receive(h, A, D)
  assert.ok(step2.events.some(e => e.includes('legacy receiver overlay: candidate receiver files match')), 'the legacy bytes were proved against the candidate')
  accept(h, A, D)
  assertState(h, D)
  assert.deepEqual(leftovers(h), [])
})

test('migration: pushing the loopback source straight at the old receiver is refused before anything stops', async t => {
  const h = fixture(t, { legacyConfig: true })
  const { B } = h.shas
  const old = preRetirementSource()
  const { D } = migrationCommits(h)
  const actionsBefore = actionsOf(h)
  const c = controls(h, B, D, { sourceText: old })
  try {
    await assert.rejects(c.context.pre(), /apply/, 'the overlay no longer applies to a candidate that already carries the change')
    assert.equal(c.events.includes('stop role and release ports'), false)
    assert.equal(c.events.includes('start candidate role'), false)
  } finally { c.close() }
  assert.equal(actionsOf(h), actionsBefore)
  assert.equal(fs.existsSync(lockPath(h)), false)
  assert.deepEqual(leftovers(h), [])
  assertLegacyState(h, B)
})

test('migration: skipping the deploy.json edit is refused by the new receiver at load, before anything stops', async t => {
  const h = fixture(t, { legacyConfig: true })
  const { B } = h.shas
  const old = preRetirementSource()
  const { A, D } = migrationCommits(h)
  await receive(h, B, A, { sourceText: old })
  accept(h, B, A)
  const actionsBefore = actionsOf(h)
  const c = controls(h, A, D)
  try {
    await assert.rejects(c.context.pre(), /receiverOverlay is retired/)
    assert.equal(c.events.includes('clone candidate'), false, 'refused at config load, before preparation')
    assert.equal(c.events.includes('stop role and release ports'), false)
  } finally { c.close() }
  assert.equal(actionsOf(h), actionsBefore)
  assert.equal(fs.existsSync(lockPath(h)), false)
  assertLegacyState(h, A)
})

test('a failed rollback cutover without a hold restores C and starts it', async t => {
  const h = fixture(t)
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    const actionsBefore = actionsOf(h)
    const c = controls(h, C, X, { failCandidate: true })
    try {
      await assert.rejects(c.context.pre(), /candidate control failed/)
      const order = c.events.filter(e => ['stop role and release ports', 'start candidate role', 'rollback stop', 'rollback start'].includes(e) || e.startsWith('verify '))
      assert.deepEqual(order, ['stop role and release ports', 'start candidate role', 'rollback stop', 'rollback start', `verify ${C.slice(0, 7)} newProcesses=false dirty=false`])
    } finally { c.close() }
    assert.equal(actionsOf(h).slice(actionsBefore.length), 'stop\nstop\nstart\n')
    assert.equal(fs.existsSync(lockPath(h)), false)
    assert.deepEqual(leftovers(h), [])
    assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), C)
    assertState(h, C)
  })
})

// Leaving the broker: every writer stops with the broker kept, the drain gate
// runs with nothing left to add to the broker, and only then does it stop.
test('rolling back from a broker release drains the broker with every writer stopped', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    const before = actionsOf(h)
    const rolled = await receive(h, C, X)
    assert.equal(actionsOf(h).slice(before.length), 'stop --keep-broker\ndrain\nstop\nstart\n')
    assert.deepEqual(rolled.events.filter(e => ['stop the app, keeping the broker', 'broker drain check', 'stop role and release ports', 'start candidate role'].includes(e)),
      ['stop the app, keeping the broker', 'broker drain check', 'stop role and release ports', 'start candidate role'])
    accept(h, C, X)
    assertState(h, X)

    // Into a broker release, or between two releases without one, nothing changes.
    const forward = actionsOf(h)
    await receive(h, X, C)
    assert.equal(actionsOf(h).slice(forward.length), 'stop\nstart\n')
    accept(h, X, C)
  })
})

test('a forward writer-stop refusal preserves brokers and resumes the original writers', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    const before = actionsOf(h)
    const c = controls(h, C, X, { failWriterStop: 'stop the app, keeping the broker' })
    try {
      await assert.rejects(c.context.pre(), /writer-stop control failed/)
      assert.equal(c.events.includes('rollback stop'), false, 'no unrestricted broker stop after a failed writer stop')
      assert.ok(c.events.includes('rollback: resume writers keeping brokers'))
    } finally { c.close() }
    assert.equal(actionsOf(h).slice(before.length), 'stop --keep-broker\nstop --keep-broker\nstart\n')
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertState(h, C)
  })
})

test('a rollback writer-stop refusal preserves candidate brokers and resumes candidate writers', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C } = h.shas
  await contained(h, async () => {
    const before = actionsOf(h)
    const c = controls(h, B, C, { failCandidate: true, failWriterStop: 'rollback: stop the app, keeping the broker' })
    try {
      await assert.rejects(c.context.pre(), /ROLLBACK DRAIN HELD/)
      assert.equal(c.events.includes('rollback stop'), false)
      assert.ok(c.events.includes('rollback: resume candidate writers keeping brokers'))
    } finally { c.close() }
    assert.equal(actionsOf(h).slice(before.length), 'stop\nstop --keep-broker\nstart\n')
    assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).phase, 'rollback-drain-held')
    assert.equal(head(h), C)
  })
})

test('a forward drain refusal resumes outgoing writers without stopping the kept brokers', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  fs.writeFileSync(`${h.actions}.held`, '')
  await contained(h, async () => {
    const before = actionsOf(h)
    const c = controls(h, C, X)
    try {
      await assert.rejects(c.context.pre(), /role-broker-drain\.sh/)
      assert.equal(c.events.includes('stop role and release ports'), false, 'the full stop never ran')
      assert.equal(c.events.includes('start candidate role'), false)
    } finally { c.close() }
    assert.equal(actionsOf(h).slice(before.length), 'stop --keep-broker\ndrain\nstop --keep-broker\nstart\n')
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertState(h, C)
  })
})

// The vm harness stubs the object transfer, so a commit made after the fixture
// must already be in the bare repository and in the role checkout it clones.
function fetchInto(h, sha) {
  for (const repo of [h.repo, h.checkout]) h.git(repo, 'fetch', '--quiet', h.seed, `+refs/heads/main:refs/scratch/${sha.slice(0, 7)}`)
}
// A commit after C whose scripts differ: the seed is the candidate source.
function scriptCommit(h, overrides) {
  for (const [path, text] of Object.entries(scriptFiles(overrides))) fs.writeFileSync(join(h.seed, path), text)
  h.git(h.seed, 'add', '.')
  h.git(h.seed, 'commit', '-m', 'scripts')
  const sha = h.git(h.seed, 'rev-parse', 'HEAD')
  fetchInto(h, sha)
  return sha
}
const START_V2 = 'printf "start-v2\\n" >> "$TASK_TEST_ACTIONS"\nexit 0\n'
const PORTS_V2 = '# inert, second version\n'
const binHashes = h => hashTree(join(h.role, 'bin'))
const scriptBackups = h => fs.readdirSync(h.role).filter(name => name.startsWith('.scripts-'))

test('a deploy installs the candidate scripts, hash-checked, after the stop and before the start', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  const D = scriptCommit(h, { 'role-start.sh': START_V2, 'role-ports.sh': PORTS_V2 })
  const before = binHashes(h)
  const actionsBefore = actionsOf(h)
  const c = await receive(h, C, D)
  const order = c.events.filter(e => ['stop role and release ports', 'step: install role scripts', 'start candidate role'].includes(e))
  assert.deepEqual(order, ['stop role and release ports', 'step: install role scripts', 'start candidate role'])
  const after = binHashes(h)
  assert.equal(after['role-start.sh'], sha256(START_V2), 'the candidate role-start.sh is installed')
  assert.equal(after['role-ports.sh'], sha256(PORTS_V2))
  assert.deepEqual(Object.keys(after).filter(name => after[name] !== before[name]).sort(), ['role-ports.sh', 'role-start.sh'], 'only the changed scripts differ')
  assert.equal(actionsOf(h).slice(actionsBefore.length), 'stop\nstart-v2\n', 'the start that ran is the candidate script')
  const lock = JSON.parse(fs.readFileSync(lockPath(h)))
  assert.equal(lock.scripts.wanted['role-start.sh'], sha256(START_V2))
  assert.equal(lock.scripts.before['role-start.sh'], before['role-start.sh'])
  assert.equal(scriptBackups(h).length, 1, 'the prior scripts are held until the push is accepted')
  assert.ok(c.events.some(e => /role script role-start\.sh: [0-9a-f]{12} -> [0-9a-f]{12}$/.test(e)))
  accept(h, C, D)
  assert.deepEqual(scriptBackups(h), [], 'acceptance drops the held scripts')
  assert.deepEqual(binHashes(h), after)
})

test('a staged script that differs from the candidate is refused, and the prior scripts return', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  const D = scriptCommit(h, { 'role-start.sh': START_V2, 'role-ports.sh': PORTS_V2 })
  await contained(h, async () => {
    const actionsBefore = actionsOf(h)
    const c = controls(h, C, D, { corruptStaged: 'role-start.sh' })
    try {
      await assert.rejects(c.context.pre(), /staged role-start\.sh \([0-9a-f]{64}\) differs from the candidate's \([0-9a-f]{64}\)/)
      assert.equal(c.events.includes('start candidate role'), false, 'the candidate never started')
      assert.ok(c.events.includes('rollback start'))
      assert.ok(c.events.includes('rollback: prior role scripts restored and verified'))
    } finally { c.close() }
    // role-ports.sh had already been installed when role-start.sh failed; contained() checks bin/ is
    // byte-identical to before, so the restore put it back.
    assert.equal(actionsOf(h).slice(actionsBefore.length), 'stop\nstop\nstart\n', 'the rollback start is the prior script')
    assert.deepEqual(scriptBackups(h), [])
    assert.deepEqual(leftovers(h), [])
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertState(h, C)
  })
})

// A cutover onto a broker release that fails after the swap: the release may
// have served, so the automatic rollback drains its broker the same way.
test('a failed cutover onto a broker release rolls back through the drain gate', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C } = h.shas
  await contained(h, async () => {
    const before = actionsOf(h)
    const c = controls(h, B, C, { failCandidate: true })
    try { await assert.rejects(c.context.pre(), /candidate control failed/) } finally { c.close() }
    assert.equal(actionsOf(h).slice(before.length), 'stop\nstop --keep-broker\ndrain\nstop\nstart\n')
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertLegacyState(h, B)
  })
})

test('a failed cutover whose broker still holds work is held, not restored, until recover finds it drained', async t => {
  const h = fixture(t, { brokerAtC: true })
  const { B, C } = h.shas
  fs.writeFileSync(`${h.actions}.held`, '')
  await contained(h, async () => {
    const before = actionsOf(h)
    const c = controls(h, B, C, { failCandidate: true })
    try {
      await assert.rejects(c.context.pre(), /ROLLBACK DRAIN HELD/)
      assert.equal(c.events.includes('rollback stop'), false, 'the broker is not stopped')
      assert.equal(c.events.includes('rollback start'), false, 'the release without a broker is not started')
    } finally { c.close() }
    assert.equal(actionsOf(h).slice(before.length), 'stop\nstop --keep-broker\ndrain\nstart\n')
    const held = JSON.parse(fs.readFileSync(lockPath(h)))
    assert.equal(held.phase, 'rollback-drain-held')
    assert.equal(head(h), C, 'the broker release stays in place')
    assert.equal(leftovers(h).length, 1, 'the original checkout is kept')

    // Still holding: recover refuses again and keeps everything.
    const again = controls(h, B, C)
    try { await assert.rejects(again.context.recover(), /ROLLBACK DRAIN HELD/) } finally { again.close() }
    assert.equal(head(h), C)

    // Drained: recover restores the original release.
    fs.rmSync(`${h.actions}.held`)
    const done = controls(h, B, C)
    try { await done.context.recover() } finally { done.close() }
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertLegacyState(h, B)
  })
})

test('a candidate that fails to start has its scripts and checkout rolled back together', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  const D = scriptCommit(h, { 'role-start.sh': START_V2, 'role-ports.sh': PORTS_V2 })
  await contained(h, async () => {
    const c = controls(h, C, D, { failCandidate: true })
    try {
      await assert.rejects(c.context.pre(), /candidate control failed/)
      const order = c.events.filter(e => ['stop role and release ports', 'step: install role scripts', 'start candidate role', 'rollback stop', 'rollback start'].includes(e))
      assert.deepEqual(order, ['stop role and release ports', 'step: install role scripts', 'start candidate role', 'rollback stop', 'rollback start'])
    } finally { c.close() }
    assert.deepEqual(scriptBackups(h), [])
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertState(h, C)
  })
})

test('a candidate without a role script is refused before anything is stopped', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  fs.rmSync(join(h.seed, 'scripts/imac-role/role-status.sh'))
  h.git(h.seed, 'add', '-A')
  h.git(h.seed, 'commit', '-m', 'drop a script')
  const D = h.git(h.seed, 'rev-parse', 'HEAD')
  fetchInto(h, D)
  await contained(h, async () => {
    const actionsBefore = actionsOf(h)
    const c = controls(h, C, D)
    try {
      await assert.rejects(c.context.pre(), /candidate has no scripts\/imac-role\/role-status\.sh/)
      assert.equal(c.events.includes('stop role and release ports'), false)
    } finally { c.close() }
    assert.equal(actionsOf(h), actionsBefore)
    assert.equal(fs.existsSync(lockPath(h)), false)
    assertState(h, C)
  })
})

test('a release without the broker drain gate is installed without it, and a failed start puts it back', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  const drain = join(h.role, 'bin/role-broker-drain.sh')
  assert.equal(fs.existsSync(drain), true)
  fs.rmSync(join(h.seed, 'scripts/imac-role/role-broker-drain.sh'))
  h.git(h.seed, 'add', '-A')
  h.git(h.seed, 'commit', '-m', 'a release from before the broker')
  const D = h.git(h.seed, 'rev-parse', 'HEAD')
  fetchInto(h, D)
  await contained(h, async () => {
    const c = controls(h, C, D, { failCandidate: true })
    try {
      await assert.rejects(c.context.pre(), /candidate control failed/)
      assert.ok(c.events.some(e => /role script role-broker-drain\.sh: [0-9a-f]{12} -> absent$/.test(e)), 'it was removed for the candidate')
      assert.ok(c.events.includes('rollback: prior role scripts restored and verified'))
    } finally { c.close() }
    assert.equal(fs.existsSync(drain), true, 'and restored with the prior scripts')
  })
  const c = await receive(h, C, D)
  assert.ok(c.events.some(e => /role script role-broker-drain\.sh: [0-9a-f]{12} -> absent$/.test(e)))
  accept(h, C, D)
  assert.equal(fs.existsSync(drain), false, 'the release without it runs without it')
})

test('a rollback that has nothing kept still refuses to start unverified scripts', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  const D = scriptCommit(h, { 'role-start.sh': START_V2 })
  const actionsBefore = actionsOf(h)
  const c = controls(h, C, D, { driftDuringStop: 'role-start.sh' })
  try {
    // The install notices the edit and refuses; no copy of the scripts exists yet to restore from.
    await assert.rejects(c.context.pre(), /installed role scripts changed since preflight/)
    assert.ok(c.events.includes('rollback stop'))
    assert.equal(c.events.includes('rollback start'), false, 'the edited launcher is never run')
    assert.equal(c.events.includes('start candidate role'), false)
  } finally { c.close() }
  assert.match(c.events.join('\n'), /ROLLBACK FAILED: rollback refuses to start: installed role-start\.sh differ from the verified preflight scripts/)
  assert.equal(actionsOf(h).slice(actionsBefore.length), 'stop\nstop\n', 'two stops and no start')
  const lock = JSON.parse(fs.readFileSync(lockPath(h)))
  assert.equal(lock.phase, 'rollback-failed', 'the attempt is retained for the operator')
  assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).scripts, undefined)
})

test('a rollback of an attempt with no recorded script hashes refuses to start, naming the attempt', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  const c = controls(h, B, C)
  try {
    c.context.attempt = { sha: C, log: join(h.role, 'deploy.git/deploy-logs/legacy.log'), before: { sha: B, dirty: true } }
    assert.throws(() => c.context.restoreRoleScripts(), new RegExp(`attempt ${C} .*legacy\\.log\\) recorded no preflight script hashes`))
  } finally { c.close() }
})

test('a bad private configuration is refused before the build, with nothing stopped or written', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  const envFile = join(h.role, 'config/imac.env')
  const good = fs.readFileSync(envFile, 'utf8')
  for (const [name, text, pattern] of [
    ['no R configured', '', /IMAC_QUARTO_R .* absolute path to an executable file \(got ''\)/],
    ['R that does not exist', 'IMAC_QUARTO_R=/nonexistent/R\n', /IMAC_QUARTO_R .* \(got '\/nonexistent\/R'\)/],
    ['R that is not executable', `IMAC_QUARTO_R=${envFile}\n`, /IMAC_QUARTO_R .* executable file/],
    ['relative R', 'IMAC_QUARTO_R=R\n', /absolute path/],
    ['malformed value', `${good}IMAC_PREVIEW_COURSE_PROJECT="in'dex"\n`, /IMAC_PREVIEW_COURSE_PROJECT .* plain word or path/],
    ['flag that is not 1', `${good}IMAC_TESTING_PREVIEW_INTEGRATION=yes\n`, /IMAC_TESTING_PREVIEW_INTEGRATION .* must be 1 or unset \(got 'yes'\)/],
  ]) {
    fs.writeFileSync(envFile, text)
    const actionsBefore = actionsOf(h)
    const c = controls(h, B, C)
    try {
      await assert.rejects(c.context.pre(), pattern, name)
      assert.equal(c.events.includes('clone candidate'), false, `${name}: nothing was prepared`)
      assert.equal(c.events.includes('stop role and release ports'), false, `${name}: nothing was stopped`)
    } finally { c.close() }
    assert.equal(actionsOf(h), actionsBefore)
    assert.equal(fs.existsSync(lockPath(h)), false)
    assert.deepEqual(leftovers(h), [])
  }
  fs.writeFileSync(envFile, good)
})

// Layer B: real git transport and hooks. The scratch pre-receive hook is an inert
// pass-through standing for a verification the vm harness already ran (the real
// pre would fetch the live role's loopback ports, which this test must not touch);
// post-receive and reference-transaction run the real coordinator.
function hooks(h, { abortMarker = false } = {}) {
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  const node = quote(process.execPath), file = quote(script.pathname), role = quote(h.role)
  const dir = join(h.repo, 'hooks')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(dir, 'pre-receive'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(join(dir, 'post-receive'), `#!/bin/sh\nexec ${node} ${file} post ${role} "$@"\n`, { mode: 0o755 })
  fs.writeFileSync(join(dir, 'reference-transaction'), abortMarker
    ? `#!/bin/sh\n${node} ${file} ref ${role} "$@"\nstatus=$?\n[ "$1" = prepared ] && exit 1\nexit $status\n`
    : `#!/bin/sh\nexec ${node} ${file} ref ${role} "$@"\n`, { mode: 0o755 })
}
function push(h, sha, ...options) {
  const env = { ...h.env, TASK_TEST_ACTIONS: h.actions }
  if (!fs.existsSync(join(h.root, 'client/.git'))) execFileSync('git', ['clone', '--local', h.seed, join(h.root, 'client')], { env, stdio: 'pipe' })
  return spawnSync('git', ['-C', join(h.root, 'client'), 'push', '--force', ...options, `file://${h.repo}`, `${sha}:refs/heads/main`], { env, encoding: 'utf8', timeout: 30000 })
}

test('real forced push of an older sha is admitted and post-receive finalizes the rollback', async t => {
  const h = fixture(t)
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    hooks(h)
    assert.throws(() => h.git(h.repo, 'config', '--get', 'receive.denyNonFastForwards'), 'the seeded bare repository does not deny non-fast-forward pushes')
    await receive(h, C, X) // the verified pre-receive outcome; the lock now waits for acceptance
    // Control: the same push is refused when the repository denies non-fast-forward updates.
    h.git(h.repo, 'config', 'receive.denyNonFastForwards', 'true')
    const denied = push(h, X)
    assert.notEqual(denied.status, 0)
    assert.match(denied.stderr, /non-fast-forward/)
    assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), C)
    assert.equal(JSON.parse(fs.readFileSync(lockPath(h))).phase, 'verified', 'a refused push leaves the verified attempt for recovery')
    h.git(h.repo, 'config', '--unset', 'receive.denyNonFastForwards')
    // The real push: receive-pack, ref update, post-receive.
    const pushed = push(h, X)
    assert.equal(pushed.status, 0, pushed.stderr)
    assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), X)
    assert.equal(fs.existsSync(lockPath(h)), false, 'post-receive removed the lock')
    assert.deepEqual(leftovers(h), [], 'post-receive removed the previous checkout')
    assertState(h, X)
    const logs = fs.readdirSync(join(h.repo, 'deploy-logs')).map(name => fs.readFileSync(join(h.repo, 'deploy-logs', name), 'utf8')).join('')
    assert.match(logs, new RegExp(`accepted: ${X}`))
    assert.equal(logs.includes('verification observation'), false, 'no network verification ran')
  })
})

test('real push whose ref update aborts after verification restores C and holds without starting it', async t => {
  const h = fixture(t, { pin: (from, candidate) => ({ fromSha: from, candidateSha: candidate }) })
  const { B, C, X } = h.shas
  // Move the pin through acceptance of C, then pin C -> X for the rollback.
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify({ ...h.config, rollbackStartHold: { fromSha: B, candidateSha: C } }))
  await receive(h, B, C)
  accept(h, B, C)
  const config = { ...h.config, rollbackStartHold: { fromSha: C, candidateSha: X } }
  fs.writeFileSync(join(h.role, 'config/deploy.json'), JSON.stringify(config))
  await contained(h, async () => {
    hooks(h, { abortMarker: true })
    await receive(h, C, X)
    const actionsBefore = actionsOf(h)
    const pushed = push(h, X)
    assert.notEqual(pushed.status, 0, 'the ref transaction was aborted')
    assert.equal(h.git(h.repo, 'rev-parse', 'refs/heads/main'), C)
    const held = JSON.parse(fs.readFileSync(lockPath(h)))
    assert.equal(held.phase, 'rollback-start-held')
    assert.equal(held.rollbackStart.attempted, false)
    assert.equal(held.rollbackStart.checkoutSha, C)
    assert.equal(head(h), C, 'the original checkout is restored')
    assert.equal(actionsOf(h).slice(actionsBefore.length), 'stop\n', 'rollback stopped the role and did not start old code')
    assert.equal(leftovers(h).length, 1, 'the unsuccessful candidate (X) is retained')
    const logs = fs.readdirSync(join(h.repo, 'deploy-logs')).map(name => fs.readFileSync(join(h.repo, 'deploy-logs', name), 'utf8')).join('')
    assert.match(logs, /Git ref transaction aborted after verification/)
    assert.equal(logs.includes('verification observation'), false, 'no network verification ran')
  })
})

test('pack-objects --revs --thin X ^C into index-pack --stdin --fix-thin: empty pack, and a positive control', async t => {
  const h = fixture(t)
  const { B, C, X } = h.shas
  await receive(h, B, C)
  accept(h, B, C)
  await contained(h, async () => {
    const pack = (target, base, candidate) => {
      const producer = spawnSync('git', ['--git-dir', h.repo, 'pack-objects', '--stdout', '--revs', '--thin'], {
        env: h.env, input: `${target}\n^${base}\n`, maxBuffer: 64 * 1024 * 1024 })
      const consumer = spawnSync('git', ['-C', candidate, 'index-pack', '--stdin', '--fix-thin'], { env: h.env, input: producer.stdout, encoding: 'utf8' })
      return { producer: producer.status, bytes: producer.stdout.length, consumer: consumer.status, stderr: consumer.stderr }
    }
    // The coordinator's preparation: a clone of the checkout (it holds C and X).
    const candidate = join(h.role, '.rehearsal-candidate')
    execFileSync('git', ['clone', '--local', '--no-checkout', h.checkout, candidate], { env: h.env, stdio: 'pipe' })
    const empty = pack(X, C, candidate)
    assert.equal(empty.producer, 0)
    assert.equal(empty.bytes, 32, 'a pack with zero objects is the 12-byte header plus the 20-byte checksum')
    assert.equal(empty.consumer, 0, `index-pack exit status for an empty pack: ${empty.stderr}`)
    // Control: the same two commands carry real objects into a repository that lacks them.
    const behind = join(h.role, '.rehearsal-behind')
    execFileSync('git', ['init', '-b', 'main', behind], { env: h.env, stdio: 'pipe' })
    execFileSync('git', ['-C', behind, 'fetch', '--quiet', h.seed, B], { env: h.env, stdio: 'pipe' })
    assert.throws(() => h.git(behind, 'cat-file', '-e', `${C}^{commit}`), 'C is absent before the control pack')
    const carried = pack(C, B, behind)
    assert.equal(carried.consumer, 0, carried.stderr)
    assert.ok(carried.bytes > 32)
    assert.equal(h.git(behind, 'cat-file', '-t', C), 'commit', 'the control pack delivered C')
  })
})

test('positive control: the containment guard refuses a role one level above the scratch container', async t => {
  const h = fixture(t)
  const { B, C } = h.shas
  const c = controls(h, B, C)
  c.context.role = dirname(h.root)
  try {
    await assert.rejects(c.context.pre(), /containment:/, 'a pre() whose role is outside the scratch container must be refused by the guard')
  } finally { c.close() }
  assert.deepEqual(strays(h), [], 'the refused attempt wrote nothing outside the container')
})

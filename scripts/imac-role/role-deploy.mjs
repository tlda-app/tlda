#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createConnection } from 'node:net'

const [mode, roleArg] = process.argv.slice(2)
const role = resolve(roleArg || join(homedir(), 'apps/tlda'))
const repo = join(role, 'deploy.git')
const checkout = join(role, 'checkout')
const lock = join(role, 'run/deploy.json')
const configPath = join(role, 'config/deploy.json')
const gitEnv = { ...process.env }
for (const key of Object.keys(gitEnv)) if (key.startsWith('GIT_')) delete gitEnv[key]
gitEnv.PATH = `${role}/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`
const zero = '0'.repeat(40)
// The two files the retired receiver overlay patched; see legacyOverlayStatus.
const receiverPaths = ['server/routes/preview-copy.mjs', 'server/routes/preview-copy.test.mjs']
// Every listener a role root can own. Which of them THIS root owns is declared
// in its private imac.env (IMAC_ROLE_LISTENERS, space-separated; absent means
// all five, the pre-split single root). Two roots on one box — testing and
// Preview — run this same receiver against disjoint sets, so a deploy to one
// never starts, verifies or rolls back the other's processes or pin.
const KNOWN_LISTENERS = ['testing', 'preview', 'static', 'executor', 'voice']
let logFd, attempt, abortReason, rollingBack = false, stage = 'receive', childGroups = new Set()
let recentOutput = ''

function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')) }
function git(path, args, env = gitEnv) {
  return execFileSync('git', ['-C', path, ...args], { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trimEnd()
}
// Worktrees registered to the live checkout. A deploy replaces the checkout
// with a fresh clone and deletes the old one, so any worktree attached to it
// loses its registration (its .git pointer stops resolving) at cutover. An
// entry whose directory is already gone is pruned, since it holds nothing;
// each one still present is returned with its branch and lock state, and the
// deploy refuses on those, so nobody's work is dropped silently.
function attachedWorktrees(checkout) {
  git(checkout, ['worktree', 'prune'])
  const self = realpathSync(checkout)
  return git(checkout, ['worktree', 'list', '--porcelain']).split('\n\n')
    .map(block => Object.fromEntries(block.split('\n').filter(Boolean).map(line => {
      const space = line.indexOf(' ')
      return space < 0 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)]
    })))
    .filter(entry => entry.worktree && (existsSync(entry.worktree) ? realpathSync(entry.worktree) : entry.worktree) !== self)
    .map(entry => ({
      path: entry.worktree,
      branch: entry.branch ? entry.branch.replace(/^refs\/heads\//, '') : ('detached' in entry ? 'detached HEAD' : 'no branch'),
      locked: 'locked' in entry ? (entry.locked || 'locked, no reason given') : null,
    }))
}
function identity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`invalid process identity probe: ${pid}`)
  const exists = () => {
    try { process.kill(pid, 0); return true }
    catch (error) {
      if (error.code === 'ESRCH') return false
      if (error.code === 'EPERM') return true
      throw error
    }
  }
  if (!exists()) return null
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim() }
  catch (error) {
    if (!exists()) return null
    throw new Error(`pid ${pid} exists but its start identity could not be measured: ${error.message}`)
  }
}
function alive(pid, signature) { return Boolean(signature) && identity(pid) === signature }
// A tab loaded before a deploy still asks for the client chunks of its own
// build the first time it needs one. Asset names are content hashes, so the
// previous build's chunks are carried into the candidate's dist/assets beside
// its own; nothing the candidate built is replaced. A file keeps its original
// time, and one older than a week is no longer carried.
const CARRIED_ASSET_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
function carryPreviousAssets(fromAssets, toAssets, now = Date.now()) {
  if (!existsSync(fromAssets) || !existsSync(toAssets)) return 0
  let carried = 0
  for (const name of readdirSync(fromAssets)) {
    const from = join(fromAssets, name), to = join(toAssets, name)
    const stat = statSync(from)
    if (!stat.isFile() || existsSync(to) || now - stat.mtimeMs > CARRIED_ASSET_MAX_AGE_MS) continue
    copyFileSync(from, to)
    utimesSync(to, stat.atime, stat.mtime)
    carried++
  }
  return carried
}

function emit(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  record(line)
  if (!process.stderr.destroyed) process.stderr.write(line)
}
function record(bytes) {
  if (logFd === undefined) return
  try { writeSync(logFd, bytes) }
  catch (error) {
    logFd = undefined
    abort(`deploy log write failed: ${error.message}`)
    if (!process.stderr.destroyed) process.stderr.write(`deploy log write failed: ${error.message}\n`)
  }
}
function save() {
  const temp = `${lock}.${process.pid}`
  writeFileSync(temp, `${JSON.stringify(attempt, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, lock)
}
function stopGroups(signal) {
  const rows = execFileSync('ps', ['-Ao', 'pid=,ppid=,pgid='], { encoding: 'utf8' }).trim().split('\n')
    .map(line => line.trim().split(/\s+/).map(Number))
  const descendants = new Set(childGroups)
  let changed
  do {
    changed = false
    for (const [pid, parent] of rows) if (descendants.has(parent) && !descendants.has(pid)) { descendants.add(pid); changed = true }
  } while (changed)
  const groups = new Set([...childGroups, ...rows.filter(([pid]) => descendants.has(pid)).map(([, , group]) => group)])
  emit(`stopping supervised process tree: pids=${[...descendants].join(',')}; groups=${[...groups].join(',')}`)
  for (const pid of groups) {
    try { process.kill(-pid, signal) }
    catch (error) {
      if (error.code === 'ESRCH') continue
      if (error.code === 'EPERM') {
        // Darwin refuses a group whose last child exited but has not yet been
        // reaped. Recheck after the failed signal: a live member still means
        // cancellation failed, and must never be mistaken for this exit race.
        const members = execFileSync('ps', ['-Ao', 'pid=,pgid=,state='], { encoding: 'utf8' }).trim().split('\n')
          .map(line => line.trim().split(/\s+/)).filter(([, group]) => Number(group) === pid)
        if (members.every(([, , state]) => state?.startsWith('Z'))) {
          emit(`process group ${pid} has no live members after ${signal} returned EPERM; awaiting child close`)
          continue
        }
      }
      throw error
    }
  }
}
function abort(reason) {
  if (rollingBack || abortReason) return
  abortReason = reason
  stopGroups('SIGKILL')
}
function checkAbort() { if (abortReason && !rollingBack) throw new Error(abortReason) }
function startChild(command, args, options = {}) {
  checkAbort()
  const child = spawn(command, args, { cwd: options.cwd || role, env: options.env || gitEnv,
    detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  if (child.pid) childGroups.add(child.pid)
  const output = bytes => {
    recentOutput = (recentOutput + bytes.toString()).slice(-8000)
    record(bytes)
  }
  child.stderr.on('data', output)
  if (!options.pipeOutput) child.stdout.on('data', output)
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') abort(`child stdin: ${error.message}`) })
  child.result = new Promise((accept, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      childGroups.delete(child.pid)
      if (code === 0) accept()
      else reject(new Error(`${abortReason || `${command} ${args.join(' ')} exited ${code ?? signal}`}\n${recentOutput.trim()}`))
    })
  })
  return child
}
async function run(name, command, args, options = {}) {
  stage = name
  recentOutput = ''
  emit(`step: ${name}`)
  const child = startChild(command, args, options)
  child.stdin.end()
  await child.result
  checkAbort()
}
function digest(path) { return createHash('sha256').update(readFileSync(path)).digest('hex') }
// The role's installed scripts. The candidate checkout is their only source:
// a deploy replaces the checkout, so anything installed from elsewhere drifts.
function scriptNames() {
  return ['role-apply-preview-config.sh', 'role-broker-drain.sh', 'role-deploy.mjs', 'role-ports.sh', 'role-serve.sh', 'role-start.sh', 'role-status.sh', 'role-stop.sh']
}
// A release from before the message broker has no drain gate; installing it
// removes the broker release's.
function optionalScript(name) { return name === 'role-broker-drain.sh' }
function digestOrNull(path) { return existsSync(path) ? digest(path) : null }
// An attempt recorded before the drain gate existed has no entry for it: absent.
function recorded(scripts, name) { return scripts[name] === undefined && optionalScript(name) ? null : scripts[name] }
function scriptDigests(dir) {
  return Object.fromEntries(scriptNames().map(name => [name, existsSync(join(dir, name)) ? digest(join(dir, name)) : null]))
}
// Install the role scripts from the candidate checkout that now stands at
// `checkout`, after the old role is stopped and before the candidate starts.
// Each file is copied beside its target, byte-compared with the source, renamed
// into place, and compared again at the target. The prior bytes are kept first,
// so a rollback can put back exactly what was verified before this deploy.
function candidateScripts(tree) {
  const wanted = {}
  for (const name of scriptNames()) {
    const path = join(tree, 'scripts/imac-role', name)
    if (!existsSync(path) && optionalScript(name)) { wanted[name] = null; continue }
    if (!existsSync(path)) throw new Error(`candidate has no scripts/imac-role/${name}; refusing to start it on the installed script`)
    wanted[name] = digest(path)
  }
  return wanted
}
function installRoleScripts() {
  const sourceDir = join(checkout, 'scripts/imac-role'), binDir = join(role, 'bin')
  const wanted = candidateScripts(checkout)
  const backup = join(role, `.scripts-${attempt.sha}-${process.pid}`)
  const before = scriptDigests(binDir)
  if (JSON.stringify(before) !== JSON.stringify(Object.fromEntries(scriptNames().map(name => [name, recorded(attempt.before.scripts, name)])))) {
    throw new Error(`installed role scripts changed since preflight: now ${JSON.stringify(before)}, preflight ${JSON.stringify(attempt.before.scripts)}`)
  }
  attempt.scripts = { backup, before, wanted }
  save()
  mkdirSync(backup, { recursive: true })
  for (const name of scriptNames()) {
    if (before[name] === null) continue
    copyFileSync(join(binDir, name), join(backup, name))
    if (digest(join(backup, name)) !== before[name]) throw new Error(`backup of installed ${name} differs from the bytes it copied`)
  }
  for (const name of scriptNames()) {
    if (wanted[name] === null) { rmSync(join(binDir, name), { force: true }); continue }
    const staged = join(binDir, `${name}.deploy-staging`)
    copyFileSync(join(sourceDir, name), staged)
    chmodSync(staged, 0o755)
    if (digest(staged) !== wanted[name]) throw new Error(`staged ${name} (${digest(staged)}) differs from the candidate's (${wanted[name]})`)
    renameSync(staged, join(binDir, name))
  }
  for (const name of scriptNames()) {
    const installed = digestOrNull(join(binDir, name))
    if (installed !== wanted[name]) throw new Error(`installed ${name} is ${installed || 'absent'}; the candidate's is ${wanted[name] || 'absent'}`)
    emit(`role script ${name}: ${before[name] === wanted[name] ? 'already' : `${(before[name] || 'absent').slice(0, 12)} ->`} ${(wanted[name] || 'absent').slice(0, 12)}`)
  }
}
function restoreRoleScripts() {
  const binDir = join(role, 'bin')
  if (!attempt.scripts) {
    // Nothing was kept, so nothing was meant to change; the installed scripts must still be the verified ones.
    const expected = attempt.before?.scripts
    if (!expected) throw new Error(`rollback refuses to start: attempt ${attempt.sha} (${attempt.log}) recorded no preflight script hashes, so the installed scripts cannot be verified`)
    const found = scriptDigests(binDir)
    const changed = scriptNames().filter(name => found[name] !== recorded(expected, name))
    if (changed.length) throw new Error(`rollback refuses to start: installed ${changed.join(', ')} differ from the verified preflight scripts and nothing was kept to restore them from`)
    emit('rollback: installed role scripts match the verified preflight set')
    return
  }
  const { backup, before } = attempt.scripts
  for (const name of scriptNames()) {
    const target = join(binDir, name)
    if (before[name] === null) { rmSync(target, { force: true }); continue }
    if (!existsSync(join(backup, name)) || digest(join(backup, name)) !== before[name]) throw new Error(`retained prior ${name} in ${backup} is missing or changed; cannot restore the verified script`)
    const staged = `${target}.deploy-staging`
    copyFileSync(join(backup, name), staged)
    chmodSync(staged, 0o755)
    if (digest(staged) !== before[name]) throw new Error(`staged prior ${name} (${digest(staged)}) differs from the verified one (${before[name]})`)
    renameSync(staged, target)
  }
  const restored = scriptDigests(binDir)
  for (const name of scriptNames()) if (restored[name] !== before[name]) throw new Error(`restored ${name} is ${restored[name]}; the prior verified script was ${before[name]}`)
  emit('rollback: prior role scripts restored and verified')
}
// The settings the launcher will boot with, read as text and judged without running
// anything: not the candidate's launcher, which an older candidate would run as a real
// boot. The launcher checks the same rules again when it starts. A line the text cannot
// show, such as a conditional assignment, is left to that second check.
function imacEnvValues() {
  const file = join(role, 'config/imac.env')
  const values = {}
  // A root mid-install may not have its private env yet; absence reads as no
  // values (checkRoleConfiguration names what is actually required, later).
  if (!existsSync(file)) return values
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?(IMAC_[A-Z0-9_]+)=(.*?)\s*$/)
    if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2')
  }
  return values
}
// This root's declared listener set. Absent or empty means every known
// listener (the pre-split single root); a present value must name a non-empty
// duplicate-free subset, or the deployment is refused naming the file.
function declaredListeners(values = imacEnvValues()) {
  const raw = values.IMAC_ROLE_LISTENERS
  if (raw === undefined || raw.trim() === '') return [...KNOWN_LISTENERS]
  const names = raw.trim().split(/\s+/)
  const bad = names.filter(name => !KNOWN_LISTENERS.includes(name))
  if (bad.length || new Set(names).size !== names.length) {
    throw new Error(`IMAC_ROLE_LISTENERS in ${join(role, 'config/imac.env')} must be a duplicate-free subset of ${KNOWN_LISTENERS.join(' ')} (got '${raw}')`)
  }
  return KNOWN_LISTENERS.filter(name => names.includes(name))
}
// The deployment config pairs this root installs and pins: imac-testing backs
// the testing server, imac-preview the preview server. A testing-owning
// root ALSO pins imac-preview: its server and its preview-integration
// watcher read that directory on every publication (TLDA_PREVIEW_DESTINATION
// in role-start.sh), so it is a consumed input of this root even though the
// Preview SERVICE is the other root's. Pinning bytes this root reads does
// not recouple the two roots' revisions.
function deploymentInputs(listeners = declaredListeners()) {
  const owned = []
  if (listeners.includes('testing')) owned.push('imac-testing', 'imac-preview')
  else if (listeners.includes('preview')) owned.push('imac-preview')
  return owned.flatMap(name => ['server.yaml', 'daemon.yaml'].map(file => join(role, 'config/deployments', name, file)))
}
// What one verification of this root must see: only its own origins and
// listeners, so verifying one root never fails on the other root's state.
function verifyPlan(cfg) {
  const mine = cfg.listeners || KNOWN_LISTENERS
  const origins = []
  if (mine.includes('testing')) origins.push('http://127.0.0.1:5176', cfg.testingOrigin)
  if (mine.includes('preview')) origins.push('http://127.0.0.1:5179', cfg.previewOrigin)
  return {
    listeners: mine,
    origins,
    executor: mine.includes('executor'),
    voice: mine.includes('voice'),
    // The served-client comparison needs the testing origin and the built
    // client; only the testing root serves that client as its own surface.
    assets: mine.includes('testing'),
  }
}
function checkRoleConfiguration() {
  const file = join(role, 'config/imac.env')
  const values = imacEnvValues()
  const listeners = declaredListeners(values)
  for (const name of ['IMAC_QUARTO_R', 'IMAC_EXECUTOR_BUILD_UTILITY_SMALL', 'IMAC_TESTING_PREVIEW_INTEGRATION', 'IMAC_PREVIEW_COURSE_PROJECT']) {
    if (name in values && !/^[A-Za-z0-9_./-]*$/.test(values[name])) throw new Error(`${name} in ${file} must be a plain word or path`)
  }
  // R renders documents: the testing server (in-process history renders) and
  // the build executor need it. A root owning neither — the Preview root —
  // is not made to provision an R it never runs.
  if (listeners.includes('testing') || listeners.includes('executor')) {
    const r = values.IMAC_QUARTO_R || ''
    let usable = r.startsWith('/')
    try { if (usable) { accessSync(r, constants.X_OK); usable = statSync(r).isFile() } } catch { usable = false }
    if (!usable) throw new Error(`IMAC_QUARTO_R in ${file} must name the R that carries the course packages as an absolute path to an executable file (got '${r}')`)
  }
  for (const name of ['IMAC_EXECUTOR_BUILD_UTILITY_SMALL', 'IMAC_TESTING_PREVIEW_INTEGRATION']) {
    if (name in values && !['', '1'].includes(values[name])) throw new Error(`${name} in ${file} must be 1 or unset (got '${values[name]}')`)
  }
}
// The receiver overlay is retired: the loopback preview-copy change it carried
// is committed in main, so a candidate builds from source alone and the
// checkout stays clean. One legacy before state remains readable exactly
// once: a canonical checkout whose only changes are the overlay's two files,
// under a stamp that names the overlay. snapshot() accepts that shape, and
// pre() then requires the candidate's copies of those files to be
// byte-identical to the overlaid ones, proving the overlay bytes are what
// landed. That deploy writes a clean stamp, so the legacy shape can never
// match again.
function legacyOverlayStatus(status, stamp) {
  if (stamp.dirty !== true || !stamp.receiverOverlay
    || typeof stamp.receiverOverlay.name !== 'string' || !stamp.receiverOverlay.name
    || !/^[a-f0-9]{64}$/.test(stamp.receiverOverlay.sha256 || '')) return false
  const lines = status.split('\n').filter(Boolean)
  const permitted = receiverPaths.flatMap(path => [` M ${path}`, `M  ${path}`])
  return lines.length === receiverPaths.length && lines.every(line => permitted.includes(line))
}
function inputFiles(listeners = declaredListeners()) {
  // The Deepgram key is the voice bridge's credential: only a voice-owning
  // root pins it. A Preview root is never made to hold a dummy secret for a
  // listener it does not run.
  const voiceInputs = listeners.includes('voice') ? [join(role, 'config/deepgram.key')] : []
  return deploymentInputs(listeners)
    .concat(['role-start.sh', 'role-stop.sh', 'role-ports.sh'].map(file => join(role, 'bin', file)),
      [join(role, 'config/imac.env'), ...voiceInputs, configPath])
}
// The outer deployment owns one schedule and evaluator. The installer distributes
// byte-identical copies here and pins both in the existing private deploy config.
// Neither is read from the candidate being pushed or replaced at app cutover.
function teachingInputs() {
  const cfg = readJson(configPath).teachingGuard
  if (!cfg || Object.keys(cfg).sort().join(',') !== 'helperSha256,scheduleSha256'
    || !/^[a-f0-9]{64}$/.test(cfg.helperSha256 || '') || !/^[a-f0-9]{64}$/.test(cfg.scheduleSha256 || '')) {
    throw new Error('deploy.json teachingGuard requires helperSha256 and scheduleSha256 from the authoritative deployment schedule installation')
  }
  const helper = join(role, 'bin/teaching-window.mjs'), schedule = join(role, 'config/teaching-windows.json')
  if (digest(helper) !== cfg.helperSha256 || digest(schedule) !== cfg.scheduleSha256) throw new Error('installed teaching evaluator or schedule differs from deployment-owned pinned bytes; deployment refused')
  return { helper, schedule }
}
async function checkTeaching(phase, sha) {
  const { helper, schedule } = teachingInputs()
  const { checkTeachingWindow, TEACHING_GUARD_VERSION } = await import(pathToFileURL(helper).href)
  if (TEACHING_GUARD_VERSION !== 2) throw new Error('installed teaching evaluator must implement operation/duration protocol version 2')
  emit(`teaching guard phase=${phase} sha=${sha}: ${checkTeachingWindow(schedule, process.env, new Date(), 'deploy')}`)
}
function snapshot() {
  const status = git(checkout, ['status', '--porcelain', '--untracked-files=all'])
  const permitted = []
  for (const target of deploymentInputs()) {
    const relative = target.slice(join(role, 'config').length + 1)
    const source = join(checkout, 'config', relative)
    if (existsSync(source) && digest(source) === digest(target)) permitted.push(`?? config/${relative}`)
  }
  const sha = git(checkout, ['rev-parse', 'HEAD'])
  if (git(checkout, ['symbolic-ref', '--short', 'HEAD']) !== 'main') throw new Error('canonical checkout must be on main')
  const stamp = readJson(join(checkout, 'server/build-info.json'))
  const legacy = legacyOverlayStatus(status, stamp)
  if (!legacy && status.split('\n').filter(Boolean).some(line => !permitted.includes(line))) throw new Error(`canonical checkout has unreviewed changes:\n${status}`)
  if (stamp.gitSha !== sha || stamp.sha !== sha || Boolean(stamp.dirty) !== legacy) throw new Error(`stamp disagrees with checkout ${sha}: gitSha=${stamp.gitSha}, sha=${stamp.sha}, dirty=${stamp.dirty}`)
  return { sha, dirty: legacy, status, scripts: scriptDigests(join(role, 'bin')), files: Object.fromEntries(inputFiles().map(path => [path, digest(path)])), stamp: digest(join(checkout, 'server/build-info.json')) }
}
function loadConfig() {
  const cfg = readJson(configPath)
  cfg.listeners = declaredListeners()
  for (const [key, listener] of [['testingOrigin', 'testing'], ['previewOrigin', 'preview']]) {
    if (!cfg.listeners.includes(listener)) continue
    const url = new URL(cfg[key])
    if (url.protocol !== 'https:' || url.origin !== cfg[key]) {
      throw new Error(`${key} must be an HTTPS origin without credentials, path, or query`)
    }
  }
  if (!Number.isInteger(cfg.verifySeconds) || cfg.verifySeconds < 1 || cfg.verifySeconds > 600) throw new Error('verifySeconds must be an integer in 1..600')
  if (cfg.rollbackStartHold !== undefined) {
    const hold = cfg.rollbackStartHold
    if (!hold || typeof hold !== 'object' || Array.isArray(hold)
      || Object.keys(hold).sort().join(',') !== 'candidateSha,fromSha'
      || typeof hold.fromSha !== 'string' || !/^[a-f0-9]{40}$/.test(hold.fromSha)
      || typeof hold.candidateSha !== 'string' || !/^[a-f0-9]{40}$/.test(hold.candidateSha)) {
      throw new Error('rollbackStartHold requires exact fromSha and candidateSha')
    }
  }
  if (cfg.heldSourceRecovery !== undefined) {
    const recovery = cfg.heldSourceRecovery
    if (!recovery || Object.keys(recovery).sort().join(',') !== 'attemptSha256,retainAt'
      || !/^[a-f0-9]{64}$/.test(recovery.attemptSha256 || '')
      || typeof recovery.retainAt !== 'string'
      || !recovery.retainAt.startsWith('recovery/') || resolve(role, recovery.retainAt) !== join(role, recovery.retainAt)) {
      throw new Error('heldSourceRecovery requires an exact attempt hash and same-role recovery path')
    }
  }
  if (cfg.receiverOverlay !== undefined) throw new Error('receiverOverlay is retired: the loopback preview-copy change is committed in main, so remove receiverOverlay from deploy.json before deploying')
  return cfg
}
function stoppedRole() {
  const markers = ['unified-server.mjs', 'classroom-server.mjs', 'serve-static-dir.mjs', 'build-executor.mjs', 'preview-integration-watch.mjs', 'deepgram-sdk-bridge.mjs', 'nats-server']
  const commands = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' })
  if (markers.some(marker => commands.includes(marker))) throw new Error('held recovery requires all role processes and writer descendants stopped')
  for (const port of [4222, 4223, 4224, 4225, 5176, 5179, 5180, 5181, 7711, 7712, 8180]) {
    try {
      execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      throw new Error(`held recovery port ${port} is occupied`)
    } catch (error) {
      if (error.status !== 1 || error.stdout?.toString().trim() || error.stderr?.toString().trim()) throw error
    }
  }
}
function claimHeldSourceRecovery(sha) {
  const cfg = loadConfig(), recovery = cfg.heldSourceRecovery
  if (!recovery || digest(lock) !== recovery.attemptSha256) throw new Error('held source recovery does not match the reviewed attempt hash')
  const prior = readJson(lock)
  if (prior.phase !== 'rollback-start-held' || prior.rollbackStart?.attempted !== false
    || prior.rollbackStart?.stopCommandExit !== 0 || prior.rollbackStart.checkoutSha !== prior.before.sha
    || alive(prior.pid, prior.signature) || alive(prior.parent, prior.parentSignature)
    || cfg.rollbackStartHold?.fromSha !== prior.before.sha || cfg.rollbackStartHold?.candidateSha !== sha
    || git(repo, ['rev-parse', 'refs/heads/main']) !== prior.before.sha) throw new Error('held source recovery state, processes or exact pin changed')
  const current = snapshot()
  if (current.sha !== prior.before.sha || current.status !== prior.before.status || current.stamp !== prior.before.stamp
    || Object.entries(prior.before.files).some(([path, hash]) => path !== configPath && current.files[path] !== hash)) throw new Error('held source recovery original checkout or private inputs changed')
  stoppedRole()
  const retainAt = join(role, recovery.retainAt)
  const parent = realpathSync(dirname(retainAt))
  if (parent !== dirname(retainAt) || !parent.startsWith(join(role, 'recovery') + '/')) throw new Error('held attempt archive must have a real private recovery parent')
  const bytes = readFileSync(lock)
  // O_EXCL is also the one-winner claim: concurrent or repeated receives cannot
  // replace this retained attempt or admit another recovery from it.
  writeFileSync(retainAt, bytes, { flag: 'wx', mode: 0o600 })
  if (digest(lock) !== recovery.attemptSha256 || digest(retainAt) !== recovery.attemptSha256) throw new Error('held attempt changed while retaining its evidence')
  return { retainAt, attemptSha256: recovery.attemptSha256 }
}
async function response(url) {
  checkAbort()
  const result = await fetch(url, { signal: AbortSignal.timeout(5000) })
  if (!result.ok) throw new Error(`${url} returned HTTP ${result.status}`)
  return result
}
async function json(url) { return (await response(url)).json() }
// The two facts this receiver needs from the preview deployment's
// server.yaml, read as text. Parsing with the checkout's own yaml package
// made preflight depend on that checkout's node_modules — true of a
// built checkout, false of a fresh second root's seed clone, whose first
// deploy was refused on the missing module before anything stopped. The
// launcher judges the same two keys from the same text shape (top-level
// scalars and sections), so receiver and launcher stay in agreement.
function previewYamlFacts(text) {
  const lines = text.split('\n')
  const scalar = name => {
    const line = lines.find(candidate => new RegExp(`^${name}:`).test(candidate))
    if (!line) return null
    return line.slice(name.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  const brokerIndex = lines.findIndex(candidate => /^broker:/.test(candidate))
  let brokerDeclared = false
  if (brokerIndex !== -1) {
    const rest = lines[brokerIndex].slice('broker:'.length).trim()
    // A flow mapping on the same line, or an indented block immediately
    // under the key (the next non-blank line), declares a broker; a bare
    // `broker:` followed by another top-level key does not.
    const next = lines.slice(brokerIndex + 1).find(candidate => candidate.trim() !== '')
    brokerDeclared = rest.startsWith('{') || (rest === '' && !!next && /^[ \t]/.test(next))
  }
  return { serverEntry: scalar('serverEntry'), brokerDeclared }
}
function previewClassroomEntry() {
  return previewYamlFacts(readFileSync(join(role, 'config/deployments/imac-preview/server.yaml'), 'utf8')).serverEntry === 'classroom'
}
async function verifyOnce(sha, cfg, requireNewProcesses = false, expectedDirty = false) {
  const plan = verifyPlan(cfg)
  const classroom = plan.listeners.includes('preview') && previewClassroomEntry()
  for (const origin of plan.origins) {
    const info = await json(`${origin}/api/build-info`)
    if (info.gitSha !== sha || info.sha !== sha || info.dirty !== expectedDirty || info.branch !== 'main') throw new Error(`${origin} serves gitSha=${info.gitSha}, sha=${info.sha}, branch=${info.branch}, dirty=${info.dirty}; wanted ${sha}, main, dirty=${expectedDirty}`)
    const health = await json(`${origin}/api/health`)
    const selectedClassroom = classroom && (origin === 'http://127.0.0.1:5179' || origin === cfg.previewOrigin)
    if (selectedClassroom
      ? info.service !== 'classroom' || health.service !== 'classroom' || health.status !== 'ok'
      : health.ok !== true || health.store !== 'up') throw new Error(`${origin} health: ${JSON.stringify(health)}`)
  }
  if (plan.executor) {
    const executor = await json('http://127.0.0.1:7711/health')
    if (executor.ok !== true || executor.revision !== sha) throw new Error(`executor health: ${JSON.stringify(executor)}; wanted ${sha}`)
  }
  for (const name of plan.listeners) {
    const pid = pidFromFile(join(role, 'run', `${name}.child.pid`))
    if (!identity(pid)) throw new Error(`${name} listener pid ${pid} is absent`)
    if (requireNewProcesses && !(attempt.kept || []).includes(name) && attempt.oldPids[name] === pid) throw new Error(`${name} kept its old listener pid ${pid}`)
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    const expected = { testing: 'unified-server.mjs', preview: classroom ? 'classroom-server.mjs' : 'unified-server.mjs', static: 'serve-static-dir.mjs', executor: 'bin/build-executor.mjs', voice: 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs' }[name]
    if (!command.includes(expected)) throw new Error(`${name} pid ${pid} runs ${command}, wanted ${expected}`)
  }
  if (plan.voice) await new Promise((accept, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: 8180 })
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('voice listener timed out at 127.0.0.1:8180')) })
    socket.once('error', reject)
    socket.once('connect', () => { socket.destroy(); accept() })
  })
  for (const broker of brokersAt(checkout)) await verifyBroker(requireNewProcesses, broker)
  if (!plan.assets) return
  const html = await (await response(`${cfg.testingOrigin}/`)).text()
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].map(match => match[1])
  const modules = scripts.filter(path => /\/assets\/.+\.js(?:\?|$)/.test(path))
  if (!modules.length) throw new Error(`${cfg.testingOrigin}/ has no built client module`)
  for (const path of modules) {
    const url = new URL(path, cfg.testingOrigin)
    if (url.origin !== cfg.testingOrigin) throw new Error(`unexpected client asset origin ${url.origin}`)
    const bytes = Buffer.from(await (await response(url)).arrayBuffer())
    const local = join(checkout, 'dist', decodeURIComponent(url.pathname).replace(/^\//, ''))
    if (createHash('sha256').update(bytes).digest('hex') !== digest(local)) throw new Error(`${url} differs from the candidate asset`)
  }
}
// The checkout runs the message broker when it ships the broker config
// (role-start.sh renders it); an older checkout runs none.
function brokerAt(tree) { return existsSync(join(tree, 'config/examples/nats-server.conf')) }
function brokerExpected() { return brokerAt(checkout) }
function brokersAt(tree) {
  if (!brokerAt(tree)) return []
  const mine = declaredListeners()
  const brokers = mine.includes('testing') ? [{ name: 'broker', port: 4222, server: 'testing', healthUrl: 'http://127.0.0.1:5176/api/health' }] : []
  // Older releases cannot start the second instance. Moving back to one must
  // drain it even though those releases still support the testing broker.
  if (mine.includes('preview') && readFileSync(join(tree, 'scripts/imac-role/role-start.sh'), 'utf8').includes('start_broker preview-broker')) {
    const file = join(role, 'config/deployments/imac-preview/server.yaml')
    let declared
    try {
      const facts = previewYamlFacts(readFileSync(file, 'utf8'))
      declared = facts.serverEntry === 'classroom' ? null : facts.brokerDeclared
    }
    catch { throw new Error('preview broker declaration could not be read; refusing lifecycle transition') }
    if (declared) {
      brokers.push({ name: 'preview-broker', port: 4224, server: 'preview', healthUrl: 'http://127.0.0.1:5179/api/health' })
    }
  }
  return brokers
}
function losingBroker(from, to) {
  const kept = new Set(brokersAt(to).map(broker => broker.name))
  return brokersAt(from).some(broker => !kept.has(broker.name))
}
function brokerPidFile(name = 'broker') { return join(role, 'run', `${name}.child.pid`) }
// The long-lived services an ordinary deploy leaves running: each one this
// root runs, whose processes are alive, and whose fingerprint for the
// candidate (role-service-fingerprint.mjs) equals the one recorded when the
// running process was launched. Every ordinary deploy used to restart voice
// and the broker, cutting off Skip's dictation (2026-11-11: 31 of 34 voice
// close/open pairs fell on deploy intervals). A service that cannot be judged
// is restarted, as before.
function servicePidsAlive(name) {
  return ['pid', 'child.pid'].every(suffix => {
    try { return Boolean(identity(pidFromFile(join(role, 'run', `${name}.${suffix}`)))) }
    catch { return false }
  })
}
function keptServices(candidate) {
  const kept = []
  const mine = declaredListeners()
  const services = [
    ...(mine.includes('voice') ? ['voice'] : []),
    ...(brokersAt(checkout).some(broker => broker.name === 'broker') && !losingBroker(checkout, candidate) ? ['broker'] : []),
  ]
  for (const name of services) {
    const recordedPath = join(role, 'run', `${name}.fingerprint`)
    if (!existsSync(recordedPath) || !servicePidsAlive(name)) continue
    if (name === 'broker' && brokersAt(checkout).some(broker => broker.name !== 'broker' && !servicePidsAlive(broker.name))) continue
    let wanted
    try {
      wanted = execFileSync(process.execPath, [join(candidate, 'scripts/imac-role/role-service-fingerprint.mjs'), candidate, name, '--role', role], { encoding: 'utf8', env: gitEnv }).trim()
    } catch (error) {
      emit(`${name}: candidate fingerprint unavailable (${String(error.message).split('\n')[0]}); restarting it`)
      continue
    }
    if (readFileSync(recordedPath, 'utf8').trim() === wanted) kept.push(name)
    else emit(`${name}: changed since it was launched; restarting it`)
  }
  return kept
}
// The installed role-stop.sh at cutover is the one being replaced, so it is
// asked to keep only what it knows how to keep.
function stopKeepArgs(kept) {
  const installed = readFileSync(join(role, 'bin/role-stop.sh'), 'utf8')
  const args = []
  if (kept.includes('broker')) args.push('--keep-broker')
  if (kept.includes('voice') && installed.includes('--keep-voice')) args.push('--keep-voice')
  if (args.length > 1 && !installed.includes('for stop_arg in')) return args.slice(0, 1)
  return args
}

// A role pidfile's pid is its first line; a second line, when present, is the
// process's start time (role-start.sh), which role-stop.sh checks.
function pidFromFile(path) { return Number(readFileSync(path, 'utf8').split('\n')[0]) }
// The broker's own greeting: a NATS server sends `INFO {json}` on connect.
async function verifyBroker(requireNewProcesses, broker = { name: 'broker', port: 4222, server: 'testing', healthUrl: 'http://127.0.0.1:5176/api/health' }) {
  const { name, port: brokerPort, server, healthUrl } = broker
  const pid = pidFromFile(brokerPidFile(name))
  if (!identity(pid)) throw new Error(`${name} listener pid ${pid} is absent`)
  if (requireNewProcesses && !(attempt.kept || []).includes('broker') && attempt.oldPids[name] === pid) throw new Error(`${name} kept its old listener pid ${pid}`)
  const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  if (!command.includes('nats-server') || !command.includes(join(role, 'data', name, 'nats-server.conf'))) throw new Error(`${name} pid ${pid} does not run nats-server with its own role configuration`)
  const info = await new Promise((accept, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: brokerPort })
    let text = ''
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error(`broker at 127.0.0.1:${brokerPort} sent no INFO within 3s (got ${JSON.stringify(text.slice(0, 200))})`)) })
    socket.once('error', reject)
    socket.on('data', chunk => {
      text += chunk
      const line = text.match(/^INFO (\{.*\}) *\r?\n/)
      if (!line) return
      socket.destroy()
      try { accept(JSON.parse(line[1])) } catch (error) { reject(new Error(`broker INFO is not JSON: ${line[1].slice(0, 200)}`)) }
    })
  })
  if (info.jetstream !== true || info.auth_required !== true) throw new Error(`broker at 127.0.0.1:${brokerPort} reports jetstream=${info.jetstream}, auth_required=${info.auth_required}, version=${info.version}; wanted both true`)
  // A listening broker is not the server having it: `up` means the testing
  // server logged in with its configured password and started the daemon link.
  const health = await json(healthUrl)
  if (health.broker !== 'up') throw new Error(`${server} server reports broker=${JSON.stringify(health.broker ?? null)} at ${healthUrl}; wanted "up" (its server.yaml broker section and TLDA_BROKER_PASSWORD must match this broker)`)
}
async function verify(sha, cfg, requireNewProcesses = false, expectedDirty = false) {
  const deadline = Date.now() + cfg.verifySeconds * 1000
  let failure
  do {
    checkAbort()
    try { await verifyOnce(sha, cfg, requireNewProcesses, expectedDirty); emit(`verified: this role's listeners (${verifyPlan(cfg).listeners.join(' ')}), ${brokerExpected() ? 'broker' : 'no broker (checkout has none)'}${verifyPlan(cfg).assets ? ' and served client' : ''} at ${sha}`); return }
    catch (error) { failure = error; emit(`verification observation: ${error.message}`) }
    await new Promise(done => setTimeout(done, 1000))
  } while (Date.now() < deadline)
  throw new Error(`verification exceeded ${cfg.verifySeconds}s: ${failure.message}`)
}
async function rollback(cfg) {
  rollingBack = true
  emit(`rollback: restoring ${attempt.before.sha}`)
  if (attempt.brokerDrainHeld) {
    // Forward refusal before any swap: restore writers against the untouched
    // broker, so the server can consume the very work that refused its removal.
    await run('rollback: stop writers keeping brokers', 'sh', [join(role, 'bin/role-stop.sh'), '--keep-broker'])
    await run('rollback: resume writers keeping brokers', 'sh', [join(role, 'bin/role-start.sh'), '--keep-broker'])
    await verify(attempt.before.sha, cfg, false, attempt.before.dirty)
    attempt.brokerDrainHeld = false
    return
  }
  // Restoring a release without a broker over one that ran with it: the broker
  // may hold work the release took in while it served. Stop every writer with
  // the broker kept, and restore only if it holds nothing undelivered;
  // otherwise hold, with the broker running and both checkouts kept.
  if (existsSync(attempt.previous) && existsSync(checkout) && losingBroker(checkout, attempt.previous)) {
    try {
      await run('rollback: stop the app, keeping the broker', 'sh', [join(role, 'bin/role-stop.sh'), '--keep-broker'])
      await run('rollback: broker drain check', 'sh', [join(role, 'bin/role-broker-drain.sh')])
    } catch (error) {
      attempt.phase = 'rollback-drain-held'
      save()
      await run('rollback: resume candidate writers keeping brokers', 'sh', [join(role, 'bin/role-start.sh'), '--keep-broker'])
      await verify(attempt.sha, cfg)
      throw new Error(`ROLLBACK DRAIN HELD: the broker release at ${checkout} holds undelivered work (${error.message}). Its writers resumed against the kept brokers; original checkout ${attempt.before.sha} remains at ${attempt.previous}; ${lock} is retained. Existing role-deploy.mjs recover retries the drain before rollback.`)
    }
  }
  await run('rollback stop', 'sh', [join(role, 'bin/role-stop.sh')])
  if (existsSync(attempt.previous)) {
    if (existsSync(checkout)) renameSync(checkout, attempt.candidate)
    renameSync(attempt.previous, checkout)
  } else if (git(checkout, ['rev-parse', 'HEAD']) !== attempt.before.sha) {
    throw new Error(`original checkout is missing at ${attempt.previous}; canonical checkout does not match ${attempt.before.sha}`)
  }
  restoreRoleScripts()
  if (attempt.rollbackStartHold) {
    const restoredSha = git(checkout, ['rev-parse', 'HEAD'])
    if (restoredSha !== attempt.before.sha) throw new Error('rollback hold: restored checkout does not match original SHA')
    attempt.phase = 'rollback-start-held'
    attempt.rollbackStart = { attempted: false, checkoutSha: restoredSha, stopCommandExit: 0 }
    save()
    throw new Error(`ROLLBACK START HELD: original checkout ${restoredSha} restored; role-stop exited 0; no old-code role-start attempted. Services are not verified running; native process/in-flight quiescence still requires supervised confirmation. Retained ${lock}; supervised safe restart required.`)
  }
  await run('rollback start', 'sh', [join(role, 'bin/role-start.sh')])
  await verify(attempt.before.sha, cfg, false, attempt.before.dirty)
  emit(`rollback: verified ${attempt.before.sha}; deployment ref unchanged`)
}
async function stdin() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.trim().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/))
}
async function pre() {
  const updates = await stdin()
  const sha = updates[0]?.[1]
  if (!/^[a-f0-9]{40}$/.test(sha || '')) throw new Error('receive input has no full candidate SHA')
  mkdirSync(join(repo, 'deploy-logs'), { recursive: true })
  const log = join(repo, 'deploy-logs', `${Date.now()}-${sha}-${process.pid}.log`)
  logFd = openSync(log, 'wx', 0o600)
  emit(`receive: ${JSON.stringify(updates)}`)
  checkAbort()
  if (updates.length !== 1 || updates[0].length !== 3 || updates[0][2] !== 'refs/heads/main' || sha === zero) throw new Error('only one non-deletion update to refs/heads/main is deployable')
  await checkTeaching('admission', sha)
  const count = Number(process.env.GIT_PUSH_OPTION_COUNT || 0)
  for (let i = 0; i < count; i++) {
    const option = process.env[`GIT_PUSH_OPTION_${i}`]
    if (option !== 'teaching-override' && !option.startsWith('teaching-message-id=')) throw new Error('iMac role deploy supports only teaching-override and teaching-message-id push options')
  }
  mkdirSync(join(role, 'run'), { recursive: true })
  attempt = { sha, log, pid: process.pid, signature: identity(process.pid), parent: process.ppid,
    parentSignature: identity(process.ppid), phase: 'preparing', candidate: join(role, `.deploy-${sha}-${process.pid}`), previous: join(role, `.previous-${sha}-${process.pid}`) }
  try { closeSync(openSync(lock, 'wx', 0o600)) }
  catch (error) {
    if (error.code === 'EEXIST') attempt.recoveryOf = claimHeldSourceRecovery(sha)
    else throw error
  }
  save()
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => abort(`cancelled by ${signal}`))
  process.stderr.on('error', error => abort(`pusher output closed: ${error.message}`))
  const ancestors = []
  let parent = process.ppid
  while (parent > 1) {
    const signature = identity(parent)
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(parent)], { encoding: 'utf8' }).trim()
    if (/sshd/.test(command)) ancestors.push({ pid: parent, signature })
    parent = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(parent)], { encoding: 'utf8' }).trim())
  }
  const watcher = setInterval(() => {
    try {
      if (!alive(attempt.parent, attempt.parentSignature) || ancestors.some(item => !alive(item.pid, item.signature))) abort('receive-pack or SSH session exited')
    } catch (error) { abort(`process watchdog failed: ${error.message}`) }
  }, 1000)
  const heartbeat = setInterval(() => emit(`progress: ${stage}, ${sha}`), 10000)
  let cfg
  try {
    stage = 'preflight'
    cfg = loadConfig()
    checkRoleConfiguration()
    if (cfg.heldSourceRecovery && !attempt.recoveryOf) throw new Error('held recovery config requires its retained stopped attempt')
    attempt.before = snapshot()
    const hold = cfg.rollbackStartHold
    if (hold && (hold.fromSha !== attempt.before.sha || hold.candidateSha !== sha)) {
      throw new Error('rollbackStartHold differs from this exact original/candidate; cutover refused')
    }
    attempt.rollbackStartHold = hold || null
    attempt.oldPids = attempt.recoveryOf
      ? readJson(attempt.recoveryOf.retainAt).oldPids || {}
      // A root that has never started (a fresh second root's first deploy)
      // has no pidfiles yet: absence is simply "no old process", the same
      // guard the broker entries below already use — not a failed read.
      : Object.fromEntries(declaredListeners().filter(name => existsSync(join(role, 'run', `${name}.child.pid`))).map(name => [name, pidFromFile(join(role, 'run', `${name}.child.pid`))])
        .concat(['broker', 'preview-broker'].filter(name => existsSync(brokerPidFile(name))).map(name => [name, pidFromFile(brokerPidFile(name))])))
    save()
    if (attempt.recoveryOf) stoppedRole()
    // The before-verification proves the state being replaced is healthy, so
    // cutover never masks breakage and rollback has a known-good target. A
    // root that has never started has no serving state to prove: no
    // pidfile for any declared listener. Pidfiles present but processes
    // dead is the opposite case — that root DID run, and verification
    // must refuse as before.
    else if (declaredListeners().every(name => !(name in attempt.oldPids))) emit('preflight: this root has never started (no listener pidfiles); no serving state to verify before its first deploy')
    else await verifyOnce(attempt.before.sha, cfg, false, attempt.before.dirty)
    const attached = attachedWorktrees(checkout)
    if (attached.length) throw new Error(`${checkout} has ${attached.length} worktree(s) registered to it, which this deploy would orphan by replacing the checkout: ${attached.map(w => `${w.path} (branch ${w.branch}${w.locked ? `, locked: ${w.locked}` : ', not locked'})`).join('; ')}`)
    await run('clone candidate', 'git', ['clone', '--local', '--no-checkout', checkout, attempt.candidate])
    stage = 'copy quarantined objects'
    emit(`step: ${stage}`)
    const producer = startChild('git', ['--git-dir', repo, 'pack-objects', '--stdout', '--revs', '--thin'], { env: { ...process.env, PATH: gitEnv.PATH }, pipeOutput: true })
    const consumer = startChild('git', ['-C', attempt.candidate, 'index-pack', '--stdin', '--fix-thin'])
    producer.stdout.pipe(consumer.stdin)
    producer.stdin.end(`${sha}\n^${attempt.before.sha}\n`)
    const packed = await Promise.allSettled([producer.result, consumer.result])
    for (const result of packed) if (result.status === 'rejected') throw result.reason
    await run('checkout candidate main', 'git', ['-C', attempt.candidate, 'checkout', '-B', 'main', sha])
    if (attempt.before.dirty) {
      for (const path of receiverPaths) {
        if (digest(join(checkout, path)) !== digest(join(attempt.candidate, path))) throw new Error(`legacy receiver overlay: candidate ${path} differs from the overlaid checkout copy; the overlay bytes must be committed unchanged before the overlay can retire`)
      }
      emit('legacy receiver overlay: candidate receiver files match the overlaid checkout bytes')
    }
    await run('diff whitespace and conflict check', 'git', ['-C', attempt.candidate, 'diff', '--check', attempt.before.sha, sha])
    let conflictScan
    try { conflictScan = git(attempt.candidate, ['grep', '-I', '-n', '-E', '^(<<<<<<<|=======|>>>>>>>)', 'HEAD', '--', '.']) }
    catch (error) { if (error.status !== 1) throw error }
    if (conflictScan) throw new Error(`conflict markers in pushed tree:\n${conflictScan}`)
    const files = git(attempt.candidate, ['ls-files', 'server', 'bin', 'shared', 'daemon', 'mcp-server', 'scripts', 'agent-launch', 'agent-runtime'])
      .split('\n').filter(file => file.endsWith('.mjs'))
    if (!files.some(file => file.startsWith('server/'))) throw new Error('candidate has no server .mjs files to validate')
    for (const file of files) await run(`syntax ${file}`, process.execPath, ['--check', join(attempt.candidate, file)])
    const receiver = readFileSync(join(attempt.candidate, 'server/routes/preview-copy.mjs'), 'utf8')
    if (!receiver.includes('TLDA_PREVIEW_COPY_HOST') || !receiver.includes('peerCheckFor')) throw new Error('candidate receiver lacks required loopback support')
    writeFileSync(join(attempt.candidate, 'server/build-info.json'), `${JSON.stringify({ gitSha: sha, sha, ref: 'main', branch: 'main', dirty: false, checkoutPath: checkout, builtAt: new Date().toISOString() }, null, 2)}\n`)
    const buildConfigDir = join(role, 'config/deployments', declaredListeners().includes('testing') ? 'imac-testing' : 'imac-preview')
    const buildEnv = { ...gitEnv, NODE_ENV: 'development', TLDA_CONFIG_DIR: buildConfigDir, TLDA_ENV: 'testing' }
    for (const [name, args] of [
      ['install pinned dependencies', ['install', '--frozen-lockfile', '--ignore-scripts']],
      ['rebuild native dependencies', ['rebuild']],
      ['apply dependency patches', ['exec', 'patch-package', '--error-on-fail']],
      ['deploy guards', ['run', 'lint:guards']],
    ]) await run(name, 'pnpm', args, { cwd: attempt.candidate, env: buildEnv })
    if (process.platform === 'darwin' && process.arch === 'arm64' && declaredListeners().includes('preview') && previewClassroomEntry()) {
      await run('build and verify Classroom audio dependency', '/bin/sh', [
        join(attempt.candidate, 'scripts/build-classroom-audio.sh'),
        join(attempt.candidate, 'node_modules/.cache/classroom-audio/9.0.2-opus-1.6.1'),
      ], { cwd: attempt.candidate, env: buildEnv })
    }
    await run('type and client build', 'pnpm', ['run', 'build'], {
      cwd: attempt.candidate, env: { ...buildEnv, NODE_ENV: 'production' },
    })
    await run('node-pty Mac helper permissions', 'chmod', ['u+x', join(attempt.candidate, `node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`)])
    await run('native SQLite and terminal startup', process.execPath, ['-e', `
const DB = require('better-sqlite3'); const db = new DB(':memory:');
if (db.prepare('select 1 as ok').get().ok !== 1) throw new Error('native SQLite query failed'); db.close();
const terminal = require('node-pty').spawn('/bin/sh', ['-c', 'printf role-pty-ready'], { name: 'xterm-color', cols: 80, rows: 24 });
let output = ''; terminal.onData(data => { output += data });
const timer = setTimeout(() => { terminal.kill(); console.error('native terminal did not exit'); process.exit(1) }, 5000);
terminal.onExit(({ exitCode }) => { clearTimeout(timer); if (exitCode !== 0 || !output.includes('role-pty-ready')) { console.error('native terminal failed', exitCode, output); process.exit(1) } console.log('native SQLite and terminal startup verified') });
`], { cwd: attempt.candidate, env: buildEnv })
    if (!existsSync(join(attempt.candidate, 'dist/index.html'))) throw new Error('client build did not produce dist/index.html')
    const builtStatus = git(attempt.candidate, ['status', '--porcelain', '--untracked-files=all'])
    if (builtStatus) throw new Error(`candidate build changed source:\n${builtStatus}`)
    emit(`candidate role scripts: ${JSON.stringify(candidateScripts(attempt.candidate))}`)
    if (JSON.stringify(snapshot()) !== JSON.stringify(attempt.before)) throw new Error('current checkout or deployment inputs changed while preparing; refusing cutover')
    checkAbort()
    await checkTeaching('role-cutover', sha)
    attempt.phase = 'cutover'; save()
    // Leaving the broker (a rollback to a release without one): stop every
    // writer first, keeping the broker, so nothing can reach it after the drain
    // check; then require it to hold nothing undelivered. A refusal fails the
    // cutover before the swap, and the failure path restarts this release.
    if (losingBroker(checkout, attempt.candidate)) {
      attempt.brokerDrainHeld = true
      save()
      try {
        await run('stop the app, keeping the broker', 'sh', [join(role, 'bin/role-stop.sh'), '--keep-broker'])
        await run('broker drain check', 'sh', [join(role, 'bin/role-broker-drain.sh')])
        attempt.brokerDrainHeld = false
        save()
      }
      catch (error) {
        attempt.brokerDrainHeld = true
        attempt.phase = 'cutover'
        save()
        throw error
      }
    }
    const kept = keptServices(attempt.candidate)
    const stopArgs = stopKeepArgs(kept)
    attempt.kept = kept.filter(name => stopArgs.includes(`--keep-${name}`))
    save()
    if (attempt.kept.length) emit(`keeping running, unchanged: ${attempt.kept.join(', ')}`)
    emit(`carried ${carryPreviousAssets(join(checkout, 'dist/assets'), join(attempt.candidate, 'dist/assets'))} client assets from the previous build`)
    await run('stop role and release ports', 'sh', [join(role, 'bin/role-stop.sh'), ...stopArgs])
    renameSync(checkout, attempt.previous)
    renameSync(attempt.candidate, checkout)
    attempt.swapped = true; save()
    stage = 'install role scripts'
    emit(`step: ${stage}`)
    installRoleScripts()
    await run('start candidate role', 'sh', [join(role, 'bin/role-start.sh'), ...attempt.kept.map(name => `--keep-${name}`)])
    await verify(sha, cfg, true)
    const running = scriptDigests(join(role, 'bin'))
    for (const name of scriptNames()) if (running[name] !== attempt.scripts.wanted[name]) throw new Error(`role script ${name} changed while the candidate started: ${running[name]}, installed ${attempt.scripts.wanted[name]}`)
    checkAbort()
    attempt.phase = 'verified'; save()
    emit(`pre-receive verified ${sha}; waiting for Git acceptance`)
  } catch (error) {
    emit(`push rejected during ${stage}: ${error.message}`)
    if (attempt.phase === 'cutover') {
      try { await rollback(cfg) }
      catch (rollbackError) {
        const held = ['rollback-start-held', 'rollback-drain-held'].includes(attempt.phase)
        if (!held) attempt.phase = 'rollback-failed'
        save()
        emit(`${held ? attempt.phase.toUpperCase() : 'ROLLBACK FAILED'}: ${rollbackError.message}; original failure: ${error.message}; retained ${lock}`)
        throw held ? rollbackError : error
      }
    }
    rmSync(attempt.candidate, { recursive: true, force: true })
    if (attempt.scripts) rmSync(attempt.scripts.backup, { recursive: true, force: true })
    if (attempt.recoveryOf) {
      const retained = attempt.recoveryOf
      if (digest(retained.retainAt) !== retained.attemptSha256) throw new Error('retained held attempt changed; preserve unresolved recovery')
      attempt = readJson(retained.retainAt)
      save()
      emit('preparation failed before cutover; original stopped held attempt restored')
    } else rmSync(lock)
    throw error
  } finally { clearInterval(watcher); clearInterval(heartbeat) }
}
async function post() {
  const updates = await stdin()
  attempt = readJson(lock)
  logFd = openSync(attempt.log, 'a')
  if (updates.length !== 1 || updates[0][1] !== attempt.sha || updates[0][2] !== 'refs/heads/main' || attempt.phase !== 'verified') throw new Error('post-receive does not match verified attempt; lock retained')
  if (git(repo, ['rev-parse', 'refs/heads/main']) !== attempt.sha) throw new Error('Git accepted ref disagrees with verified attempt; lock retained')
  emit(`accepted: ${attempt.sha}`)
  checkAbort()
  rmSync(attempt.previous, { recursive: true })
  if (attempt.scripts) rmSync(attempt.scripts.backup, { recursive: true, force: true })
  rmSync(lock)
}
async function cancel() {
  const held = readJson(lock)
  if (!alive(held.pid, held.signature)) throw new Error(`coordinator ${held.pid} is absent; phase=${held.phase}; use recover, not an unverified kill`)
  process.kill(held.pid, 'SIGTERM')
  emit(`cancellation requested: coordinator ${held.pid}; waiting for stop/rollback`)
  const end = Date.now() + (loadConfig().verifySeconds + 60) * 1000
  while (Date.now() < end && alive(held.pid, held.signature)) await new Promise(done => setTimeout(done, 500))
  if (alive(held.pid, held.signature)) throw new Error(`cancellation did not complete; coordinator ${held.pid} still runs; log=${held.log}`)
  if (existsSync(lock)) throw new Error(`coordinator stopped but attempt remains unresolved: ${readFileSync(lock, 'utf8')}`)
  emit(`cancelled: coordinator stopped and lock released; log=${held.log}`)
}
async function recover() {
  attempt = readJson(lock)
  if (alive(attempt.pid, attempt.signature) || alive(attempt.parent, attempt.parentSignature)) throw new Error('attempt or receive-pack still runs; use cancel')
  logFd = openSync(attempt.log, 'a')
  const refs = git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/main'])
  const accepted = refs || null
  const cfg = loadConfig()
  if (attempt.phase === 'rollback-start-held') {
    throw new Error(`Rollback start remains held for ${attempt.before.sha}; no services started or acceptance verified. Retained ${lock}; supervised safe restart required.`)
  }
  if (attempt.recoveryOf && attempt.phase === 'preparing') {
    const retained = attempt.recoveryOf
    if (digest(retained.retainAt) !== retained.attemptSha256) throw new Error('retained held attempt changed; recovery refused')
    const prior = readJson(retained.retainAt)
    stoppedRole()
    if (git(checkout, ['rev-parse', 'HEAD']) !== prior.before.sha || accepted !== prior.before.sha) throw new Error('held recovery preparation changed original checkout or accepted ref')
    rmSync(attempt.candidate, { recursive: true, force: true })
    attempt = prior
    save()
    emit('interrupted preparation restored original stopped held attempt; no services started')
    return
  }
  if (accepted === attempt.sha && attempt.phase === 'verified') {
    await verify(attempt.sha, cfg)
    rmSync(attempt.previous, { recursive: true, force: true })
    emit(`recovered acceptance: ${attempt.sha}`)
  } else if (['cutover', 'verified', 'rollback-failed', 'rollback-drain-held'].includes(attempt.phase)) {
    await rollback(cfg)
  } else emit('recovery: preparation never reached cutover')
  rmSync(attempt.candidate, { recursive: true, force: true })
  if (attempt.scripts) rmSync(attempt.scripts.backup, { recursive: true, force: true })
  rmSync(lock)
}
async function abortedRef() {
  if (process.argv[4] !== 'aborted' || !existsSync(lock)) return
  const updates = await stdin()
  attempt = readJson(lock)
  if (!updates.some(update => update[1] === attempt.sha && update[2] === 'refs/heads/main')) return
  if (attempt.phase !== 'verified' || alive(attempt.pid, attempt.signature)) throw new Error('ref abort does not match a completed verifier; attempt retained')
  logFd = openSync(attempt.log, 'a')
  emit('Git ref transaction aborted after verification; restoring previous role')
  await rollback(loadConfig())
  rmSync(attempt.candidate, { recursive: true, force: true })
  if (attempt.scripts) rmSync(attempt.scripts.backup, { recursive: true, force: true })
  rmSync(lock)
}
async function install() {
  // The two canonical role roots: testing's and Preview's. Each installs the
  // same guarded machinery against its own checkout, remote and lock.
  const canonicalRoots = [join(homedir(), 'apps/tlda'), join(homedir(), 'apps/tlda-preview')]
  if (!canonicalRoots.includes(role)) throw new Error(`installation requires a canonical role root (${canonicalRoots.join(' or ')}), got ${role}`)
  if (existsSync(repo) || existsSync(lock)) throw new Error('deploy repository or unresolved attempt already exists; refusing to overwrite')
  loadConfig()
  const start = join(role, 'bin/role-start.sh')
  let script = readFileSync(start, 'utf8')
  for (const [from, to] of [
    ['$CHECKOUT/config/deployments/${dep%%:*}/$f', '$ROLE/config/deployments/${dep%%:*}/$f'],
    ["$CHECKOUT/config/deployments/imac-preview", "$ROLE/config/deployments/imac-preview"],
  ]) {
    const oldCount = script.split(from).length - 1
    const newCount = script.split(to).length - 1
    if (oldCount === 1 && newCount === 0) script = script.replace(from, to)
    // Already in the current form: a fresh root seeded with the current
    // launcher needs no rewrite. The imac-preview path legitimately occurs
    // more than once there (the testing server and the watcher both read
    // the destination directory); what must never appear is the old
    // checkout-relative form beside it, or neither form at all.
    else if (oldCount !== 0 || newCount === 0) throw new Error(`installed role-start has an ambiguous deployment config path: ${from} (old form ×${oldCount}, current form ×${newCount})`)
  }
  const moves = []
  const ownedDeployments = []
  if (declaredListeners().includes('testing')) ownedDeployments.push('imac-testing', 'imac-preview')
  else if (declaredListeners().includes('preview')) ownedDeployments.push('imac-preview')
  for (const name of ownedDeployments) for (const file of ['server.yaml', 'daemon.yaml']) {
    const source = join(checkout, 'config/deployments', name, file)
    const target = join(role, 'config/deployments', name, file)
    if (!existsSync(source)) throw new Error(`private config migration source missing: ${source}`)
    if (existsSync(target) && digest(source) !== digest(target)) throw new Error(`private config migration would overwrite different bytes at ${target}`)
    moves.push({ source, target })
  }
  const status = git(checkout, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean)
  const permitted = moves.map(item => `?? ${item.source.slice(checkout.length + 1)}`)
  if (status.some(line => !permitted.includes(line))) throw new Error(`unreviewed changes before installation:\n${status.join('\n')}`)
  if (git(checkout, ['symbolic-ref', '--short', 'HEAD']) !== 'main') throw new Error('canonical checkout must be on main before installation')
  const sha = git(checkout, ['rev-parse', 'HEAD'])
  const stamp = readJson(join(checkout, 'server/build-info.json'))
  if (stamp.gitSha !== sha || stamp.sha !== sha || (stamp.dirty && status.length === 0)) throw new Error('current stamp must describe main and only the approved config migration before installation')
  const upstream = git(checkout, ['show', 'refs/deploy/bootstrap:scripts/imac-role/role-deploy.mjs'])
  if (upstream !== readFileSync(fileURLToPath(import.meta.url), 'utf8').trimEnd()) throw new Error('installed deploy mechanism differs from the operator-fetched main at refs/deploy/bootstrap')
  for (const { source, target } of moves) {
    mkdirSync(dirname(target), { recursive: true })
    if (!existsSync(target)) copyFileSync(source, target)
    if (digest(source) !== digest(target)) throw new Error(`private config copy verification failed: ${target}`)
  }
  await run('seed bare deployment repository', 'git', ['clone', '--bare', '--local', checkout, repo])
  git(repo, ['config', 'receive.advertisePushOptions', 'true'])
  for (const ref of git(repo, ['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean)) git(repo, ['update-ref', '-d', ref])
  git(repo, ['update-ref', 'refs/deploy/base', git(checkout, ['rev-parse', 'HEAD'])])
  const installed = join(role, 'bin/role-deploy.mjs')
  if (resolve(fileURLToPath(import.meta.url)) !== installed) copyFileSync(fileURLToPath(import.meta.url), installed)
  for (const [hook, phase] of [['pre-receive', 'pre'], ['post-receive', 'post'], ['reference-transaction', 'ref']]) {
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`
    writeFileSync(join(repo, 'hooks', hook), `#!/bin/sh\nexec /opt/homebrew/bin/node ${quote(installed)} ${phase} ${quote(role)} "$@"\n`, { mode: 0o755 })
  }
  writeFileSync(`${start}.deploy-staging`, script, { mode: 0o755 })
  renameSync(`${start}.deploy-staging`, start)
  snapshot()
  emit(`installed guarded remote at ${repo}; main deployment ref absent; no services restarted`)
}

try {
  const action = { pre, post, ref: abortedRef, cancel, recover, install }[mode]
  if (!action) throw new Error('usage: role-deploy.mjs install|pre|post|cancel|recover [role-root]')
  await action()
} catch (error) {
  emit(`FAIL: ${stage}: ${error.message}`)
  process.exitCode = 1
} finally { if (logFd !== undefined) closeSync(logFd) }

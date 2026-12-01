import fs from 'node:fs'
import path from 'node:path'
import { execFile as execFileCb } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'
import { createEditClusterDebouncer } from './edit-cluster.mjs'
import { createGitProjectSync, safeRefPart } from './git-project-sync.mjs'
import { createRemoteGitBridge } from './remote-git-bridge.mjs'
import { historySeedRef } from '../shared/history-seed-ref.mjs'
import { createGitRemotes } from '../shared/git-remotes.mjs'
import { nearestEnclosingProjects } from '../shared/project-picker.mjs'
import { documentRootsToDeclare, normalizeDocumentRoots } from '../shared/document-roots.mjs'
import { redactProcessError, redactUrlCredentials } from '../shared/redact-url-credentials.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'
import { createStagedIndexWatcher } from './staged-index-watcher.mjs'
import { credentialFreeGitUrl, gitHttpInvocation, sourceOperationGitOptions } from '../shared/git-http-credentials.mjs'
import { coalesceInflight } from '../shared/inflight-coalesce.mjs'
import { parseActorTrailers } from '../shared/revision-actor-trailers.mjs'
import { installSandboxPush, launchSandboxRename } from './sandbox-push.mjs'
import { renameLocalProjectName } from './project-name-rename.mjs'
import { applyBookItemRename, planBookItemRename } from './book-item-rename.mjs'
import { isLeanReadingFile } from '../shared/tex-deps.mjs'

const defaultExecFile = promisify(execFileCb)
const watchSourceTree = (root, onChange) => fs.watch(root, { recursive: true, persistent: true }, onChange)

export function createRuntimeSourceWatcher({ sourceDir, watchedMembers, membersReady = () => true, note, watch = watchSourceTree, discoverMembers = null, onDiscoveryError = () => {} }) {
  const pending = new Set()
  let discovering = false
  const discover = () => {
    if (discovering || !pending.size) return
    discovering = true
    setImmediate(async () => {
      const changed = [...pending]
      pending.clear()
      try {
        for (const file of await discoverMembers(changed)) {
          watchedMembers.add(file)
          note(file)
        }
      } catch (error) { onDiscoveryError(error) }
      finally { discovering = false; discover() }
    })
  }
  return watch(sourceDir, (_eventType, filename) => {
    if (filename == null) {
      note(watchedMembers.values().next().value || path.join(sourceDir, '__tlda_ambiguous_source_event__'))
      return
    }
    const file = path.resolve(sourceDir, String(filename))
    // A new binding may not yet have a local revision naming its closure.
    // Retain its edits until recovery derives that membership; Git's own
    // writes must never feed the edit cluster back into itself.
    const relative = path.relative(sourceDir, file).split(path.sep)
    if (watchedMembers.has(file) || (!membersReady() && !relative.includes('.git'))) note(file)
    else if (discoverMembers && !relative.includes('..') && !relative.includes('.git')) {
      // The recursive parent subscription also reports a newly created checks
      // directory. Its files can already exist before the OS installs the child
      // watch, so resolve that bounded subtree as well as individual Lean saves.
      const lean = isLeanReadingFile(relative.join('/'))
      let checksDirectory = false
      if (relative[0] === 'checks') {
        try { checksDirectory = fs.statSync(file).isDirectory() } catch { /* Removed. */ }
      }
      if (lean || checksDirectory) { pending.add(file); discover() }
    }
  })
}

function bindingId(project, sourceDir) {
  return Buffer.from(`${project}\0${path.resolve(sourceDir)}`).toString('base64url')
}

const SYNC_REFUSAL_REMINDER_MS = 30 * 60 * 1000

// Which refusals were told within the reminder interval, one per signature
// (refusal and saver). Entries older than the interval are dropped whenever
// one is told, so the map holds only what the interval needs, however many
// savers and reasons a long-lived daemon sees.
export function createRefusalWindow(windowMs) {
  const told = new Map() // signature → when it was last told
  return {
    shouldTell(signature, now) {
      for (const [key, at] of told) if (now - at >= windowMs) told.delete(key)
      if (told.has(signature)) return false
      told.set(signature, now)
      return true
    },
    clear: () => told.clear(),
    get size() { return told.size },
  }
}
// Startup recovery and head changes share this many git pipelines, and
// repository preparation has as many of its own. Each start of the testing
// daemon re-settled about 60 projects four at a time beside four preparations
// and the welcome's head changes, about nine pipelines at once, and the Mini's
// load reached 25 (2026-11-11).
const GIT_CONCURRENCY = 2

// Recovery-probe backoff for a project whose checkout cannot be read. The
// first retry waits the base, each further failure doubles it, and the cap
// bounds the steady-state probe rate. Proposed values: 30 s base, 5 min cap.
// A repair is a human-timescale act, so noticing it within minutes is prompt
// enough, and one git status per broken binding per 5 min is cheap enough to
// run forever. The chief settles the numbers; these are the proposal.
const RECOVERY_BACKOFF_BASE_MS = 30_000
const RECOVERY_BACKOFF_CAP_MS = 300_000

/**
 * The sentence a refused settle puts in front of a person: what the server
 * answered, what it means for the edit they just made, and what to do.
 *
 * `WrongHead` is the one that cost a night (2026-10-20): the server's accepted
 * revision had moved on through another path (the in-app editor), every
 * proposal from the checkout was refused as not descending from it, and the
 * only words anywhere were the status name in this daemon's log. The checkout
 * went clean after each save, so nothing looked wrong and nothing built. The
 * sentence names both revisions and the one command that makes the next save
 * a child of the accepted head.
 *
 * A status with its own `reason` (the branch rule composes one) keeps it; one
 * with none reports the status rather than inventing prose for it.
 */
const rootPaths = roots => (Array.isArray(roots) ? roots : [])
  .map(root => (typeof root === 'string' ? root : root?.path))
  .filter(Boolean)
  .map(root => String(root).replace(/\\/g, '/').replace(/^\.?\/+/, ''))
const samePaths = (a, b) => a.length === b.length && a.every(path => b.includes(path))

// Refusals that mean a save did not reach the project, which raise the
// per-document sync-error badge. `failed` is a settle that threw.
const CRITICAL_SYNC_REFUSALS = new Set(['not-on-work-branch', 'WrongHead', 'renamed', 'conflicted', 'unrelated-histories', 'failed'])
export function syncRefusalIsCritical(status) {
  return CRITICAL_SYNC_REFUSALS.has(status)
}

export function describeSyncRefusal({ project, sourceDir, result }) {
  if (result?.reason) return result.reason
  const status = result?.status || 'unknown'
  if (status === 'WrongHead' && result?.head) {
    const head = String(result.head)
    const mine = result.revision ? String(result.revision).slice(0, 7) : 'this checkout\'s revision'
    return `${project}: your edits are not reaching the project. The server's accepted revision is ${head.slice(0, 7)}, `
      + `and ${mine} does not descend from it: revisions from another editor (the in-app editor or another checkout) were accepted first. `
      + `Nothing saved here since then has been built. To fix it, bring this checkout onto the accepted revision, `
      + `then save once more:\n\n    git -C ${sourceDir} merge ${head}\n\nThe next settle is then a child of the accepted head and goes through.`
  }
  if (status === 'renamed' && result?.renamedTo) {
    const to = String(result.renamedTo)
    return `${project}: this project is now ${to} on the server, and this checkout still carries the name ${project}, so your save was not sent. `
      + `It is committed on this checkout's work branch${result.revision ? ` as ${String(result.revision).slice(0, 7)}` : ''}; nothing is lost. `
      + `The rename has not reached this machine's daemon. It finishes here with:\n\n    tlda project rename ${project} --name ${to}\n\nThe next save then goes to ${to}.`
  }
  return `${project}: proposal not accepted: ${status}`
}

/**
 * The sentence a broken binding puts in front of a person: the project, the
 * bound directory, the git error the probe actually got, and when it was
 * observed. All four are in the process at that moment, so all four go in the
 * message; anything less sends the reader to the log for what the daemon
 * already held.
 */
export function describeRecoveryProbeFailure({ project, sourceDir, error, observedAt }) {
  const when = observedAt instanceof Date ? observedAt.toISOString() : String(observedAt)
  const detail = (error?.message ? String(error.message) : String(error)).trim()
  return `${project}: the checkout bound at ${sourceDir} cannot be read, so nothing saved there is reaching the project `
    + `(recovery probe failed at ${when}): ${detail}`
}

export function createGitSyncManager({ bindingsFile, daemonId, server, token = null, log = console, watch = watchSourceTree, execFile: rawExecFile = defaultExecFile, createProjectSync = createGitProjectSync, remoteUrlFor = null, quietMs = 250, recoverySweepMs = 1500, recoveryBackoffBaseMs = RECOVERY_BACKOFF_BASE_MS, recoveryBackoffCapMs = RECOVERY_BACKOFF_CAP_MS, fetchViewing = null, ownsSourceDir = null, onProposalSubmitted = null, onDocumentsDropped = async () => {}, onSyncRefused = async () => {}, onSyncChanged = async () => {}, onSourceStartupWarning = async () => {}, onRemotePublishFailed = async () => {}, addDocumentRoot = null, resolveProposalActor = null, settleProposalActor = null, preserveAcceptedBuildTree = false, automaticEdits = true, followSandboxRename = launchSandboxRename, recoveryOperation = 'unknown', syncRefusalReminderMs = SYNC_REFUSAL_REMINDER_MS, branchRefusalAfterMs = 60_000 } = {}) {
  if (!bindingsFile || !daemonId || !server) throw new Error('bindingsFile, daemonId, and server are required')
  const recordSourceTiming = createSourceTimingLog(log)

  // URL userinfo is only an internal transport input. Strip it before any
  // child invocation, including remote add/set-url, so Git cannot persist or
  // print it. Network commands receive their header through the environment.
  const execFile = async (file, args, options = {}) => {
    const invocation = file === 'git' ? gitHttpInvocation(args, options) : { args, options }
    try { return await rawExecFile(file, invocation.args, invocation.options) } catch (error) { throw redactProcessError(error) }
  }

  const runtimes = new Map()
  const movingProjects = new Set()
  const projectOperations = new Map()
  async function withProjectOperation(project, operation) {
    if (movingProjects.has(project)) throw new Error(`${project}: its checkout directory is being renamed`)
    projectOperations.set(project, (projectOperations.get(project) || 0) + 1)
    try { return await operation() } finally {
      const remaining = projectOperations.get(project) - 1
      if (remaining) projectOperations.set(project, remaining)
      else projectOperations.delete(project)
    }
  }
  const starts = new Map()
  const repositoryStarts = new Map()
  const repositoryRecoveries = new Map()
  // Lifetime tokens only; the bindings file remains the source of current data.
  const bindingGenerations = new Map()
  const bindingGeneration = Symbol('binding generation')
  function observeBinding(project, value) {
    let generation = bindingGenerations.get(project)
    if (!generation || !isDeepStrictEqual(generation.value, value)) {
      generation = { value: structuredClone(value) }
      bindingGenerations.set(project, generation)
    }
    return generation
  }
  function bindingIsCurrent(item) {
    const value = load()[item.project]
    return value !== undefined && item[bindingGeneration] === observeBinding(item.project, value)
  }
  let closed = false
  function cancelledStart(project) {
    return Object.assign(new Error(`${project}: source startup was cancelled by unbind or close`), { code: 'ERR_SOURCE_START_CANCELLED' })
  }
  function assertCurrentStart(item, reservation) {
    if (closed || starts.get(item.project) !== reservation || !bindingIsCurrent(item)) throw cancelledStart(item.project)
  }
  function gitLimiter() {
    const waiters = []
    let active = 0
    return async run => {
      if (active >= GIT_CONCURRENCY) await new Promise(resolve => waiters.push(resolve))
      else active++
      try { return await run() } finally {
        const next = waiters.shift()
        if (next) next()
        else active--
      }
    }
  }
  // Local preparation cannot borrow a slot held by network recovery. A later
  // welcome can add bindings while every recovery operation is waiting.
  const withStartupSlot = gitLimiter()
  // Startup recovery and head changes share the other.
  const withGitSlot = gitLimiter()
  // Object identity is the runtime generation: rebinding the same project
  // cannot make work captured from its removed runtime current again.
  const runtimeIsActive = runtime => runtimes.get(runtime.item.project) === runtime

  async function serializeRepository(pending, repository, run, withSlot) {
    const previous = pending.get(repository) || Promise.resolve()
    const starting = previous.catch(() => {}).then(() => withSlot(run))
    pending.set(repository, starting)
    try { return await starting } finally {
      if (pending.get(repository) === starting) pending.delete(repository)
    }
  }

  async function initializeRepository(item, reservation) {
    const repository = await withStartupSlot(async () => {
      assertCurrentStart(item, reservation)
      await fs.promises.mkdir(item.sourceDir, { recursive: true })
      assertCurrentStart(item, reservation)
      const sourceDir = await fs.promises.realpath(item.sourceDir)
      let commonDir
      try {
        const { stdout } = await execFile('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: sourceDir, encoding: 'utf8' })
        commonDir = path.resolve(sourceDir, stdout.trim())
      } catch (error) {
        // An uninitialized checkout gets the same key its Git directory will
        // have. A broken existing Git directory must remain a reported failure.
        try { await fs.promises.lstat(path.join(sourceDir, '.git')) } catch (probeError) {
          if (probeError.code === 'ENOENT') return path.join(sourceDir, '.git')
          throw probeError
        }
        throw error
      }
      return fs.promises.realpath(commonDir)
    })
    return serializeRepository(repositoryStarts, repository, async () => {
      assertCurrentStart(item, reservation)
      const runtime = await initialize(item, reservation)
      runtime.repository = repository
      return runtime
    }, withStartupSlot)
  }

  function finishStartup(runtime) {
    // A source-room owner reconciles its durable drafts before submitting an
    // explicit snapshot. Startup must not publish the retained working tree.
    if (!automaticEdits) return Promise.resolve(runtime)
    if (!runtimeIsActive(runtime)) return Promise.resolve(runtime)
    if (runtime.startupRecovery) return runtime.startupRecovery
    if (runtime.startupStarted) return Promise.resolve(runtime)
    runtime.startupStarted = true
    const recovering = serializeRepository(repositoryRecoveries, runtime.repository,
      () => runtimeIsActive(runtime) ? runtime.recoverStartup() : runtime, withGitSlot)
    runtime.startupRecovery = recovering
    recovering.then(
      () => { runtime.startupRecovery = null },
      () => { runtime.startupRecovery = null },
    )
    return recovering
  }

  // Live-viewing predicate, mirroring isLiveViewingContext/isViewedFromViewing
  // (server/lib/build-dispatch.mjs) without importing the server's dispatcher
  // into the daemon: a context names the project it saw, and counts while its
  // heartbeat is fresh. The constant is duplicated deliberately so the two
  // stay greppable; change both together.
  const VIEWING_LIVE_MS = 15_000
  function liveViewedDocs(viewing, now = Date.now()) {
    const docs = new Set()
    for (const context of Object.values(viewing || {})) {
      if (!context || typeof context.doc !== 'string' || !Number.isFinite(context.updatedAt)) continue
      const age = now - context.updatedAt
      if (age >= 0 && age <= VIEWING_LIVE_MS) docs.add(context.doc)
    }
    return docs
  }

  // Missed-watch recovery: fs.watch delivery is best-effort, and a dropped
  // event has no other trigger on a local binding, so the edit sits silent
  // until the next event — measured at 112-119s on testing 2026-10-01. One
  // manager-level sweep re-derives dirt only for locally-bound projects with
  // live viewing presence, and feeds the ordinary debounce path only when
  // tracked content actually differs, so the fast path is untouched and an
  // unviewed tree costs nothing. Detection lands within one sweep period plus
  // the debounce quiet window (1.75s at defaults).
  //
  // Steady state is one viewing fetch per period plus one git status per
  // bound viewed project per period — zero subprocesses when nothing bound is
  // viewed. A failed fetch logs and skips the round: fs.watch behavior is
  // unchanged, and the sweep never broadens to all bindings as a fallback.

  // Per-project recovery-probe failure state: project -> { signature,
  // observedAt, failures, nextProbeAt, reported }. A probe that fails
  // structurally — the bound directory is not a usable git repository — would
  // fail identically on every sweep, so the failure is recorded once and the
  // project's probes back off exponentially to the cap. The binding itself is
  // never touched: this state suppresses the retry, not an unbind, and a
  // binding change or a successful probe resets it.
  const recoveryProbeFailures = new Map()
  const recoveryBackoffBase = Number(recoveryBackoffBaseMs) > 0 ? Number(recoveryBackoffBaseMs) : RECOVERY_BACKOFF_BASE_MS
  const recoveryBackoffCap = Number(recoveryBackoffCapMs) > 0 ? Number(recoveryBackoffCapMs) : RECOVERY_BACKOFF_CAP_MS

  let recoverySweepInFlight = false

  // Record a failed recovery probe: one log line and one refusal report for a
  // new failure, silence for an identical repeat. The repeat carries no new
  // information — the failure is already on record and the backoff below is
  // already suppressing the retry — so logging it again is how one broken
  // binding produced thousands of identical sweep lines.
  async function noteRecoveryProbeFailure(runtime, error) {
    const { project, sourceDir } = runtime.item
    const observedAt = new Date().toISOString()
    const message = error?.message || String(error)
    const signature = `broken-binding\n${sourceDir}\n${message}`
    const prior = recoveryProbeFailures.get(project)
    const isRepeat = Boolean(prior && prior.signature === signature)
    const failures = (isRepeat ? prior.failures : 0) + 1
    const delay = Math.min(recoveryBackoffBase * 2 ** (failures - 1), recoveryBackoffCap)
    recoveryProbeFailures.set(project, {
      signature,
      observedAt,
      failures,
      nextProbeAt: Date.now() + delay,
      reported: isRepeat ? prior.reported : false,
    })
    // An identical repeat stays silent only when the failure was actually
    // reported: a broken report channel must not convert one missed report
    // into a failure that is never surfaced.
    if (isRepeat && prior.reported) return
    log.warn(`${project}: recovery sweep failed in ${sourceDir} (observed ${observedAt}): ${message}`)
    try {
      // The existing sync-refusal path: the same report a refused settle
      // makes, so the failure is said where a person is instead of only in
      // this log. The reason is unique per observation (it carries the time),
      // so this never dedups against an earlier report.
      await runtime.reportSyncRefusal({
        status: 'broken-binding',
        reason: describeRecoveryProbeFailure({ project, sourceDir, error, observedAt }),
      })
      const current = recoveryProbeFailures.get(project)
      if (current && current.signature === signature) current.reported = true
    } catch (reportError) {
      // Reporting is best effort: the failure is logged above, and a broken
      // report channel must not wedge the sweep.
      log.warn(`${project}: the refusal could not be reported: ${reportError?.message || reportError}`)
    }
  }

  // A probe that reads the checkout again after a recorded failure: readers
  // ask again. A probe that never failed says nothing; it runs every sweep.
  async function clearRecoveryProbeFailure(runtime) {
    if (!recoveryProbeFailures.delete(runtime.item.project)) return
    try {
      await runtime.noticeSyncChanged()
    } catch (clearError) {
      // Best effort like the report above: the probe already succeeded, and a
      // broken report channel must not wedge the sweep.
      log.warn(`${runtime.item.project}: the recovery could not be reported: ${clearError?.message || clearError}`)
    }
  }

  // The sweep and the sync-state read walk bindings' closures; a slow one is
  // what to look at when the daemon stalls (2026-11-30: 177 s on the Mini).
  const SLOW_SYNC_READ_MS = 2000
  async function recoverySweep() {
    if (recoverySweepInFlight || !fetchViewing) return
    recoverySweepInFlight = true
    const sweepStarted = Date.now()
    let swept = 0
    try {
      const viewed = liveViewedDocs(await fetchViewing())
      const now = Date.now()
      for (const project of viewed) {
        const runtime = runtimes.get(project)
        if (!runtime || runtime.item.remote || runtime.settleInFlight) continue
        const failure = recoveryProbeFailures.get(project)
        if (failure && now < failure.nextProbeAt) continue
        let dirty
        try {
          swept += 1
          dirty = await runtime.sync.dirtyTrackedMembers()
        } catch (error) {
          // The executor closes before the manager during daemon shutdown.
          // Its rejected read says nothing about the checkout's health.
          if (!runtimeIsActive(runtime) || closed
            || (error?.code === 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE' && error.reason === 'closed')) continue
          await noteRecoveryProbeFailure(runtime, error)
          continue
        }
        if (!runtimeIsActive(runtime) || closed) continue
        await clearRecoveryProbeFailure(runtime)
        // Recheck after the git-status await: a watch settle may have started
        // while it was in flight, and noting now would duplicate its submit.
        if (runtime.settleInFlight) continue
        if (dirty.length) runtime.cluster.note(path.join(runtime.item.sourceDir, dirty[0]), 'recovery')
      }
    } catch (error) {
      // Best-effort liveness probe: a failed round must neither crash the
      // daemon nor wedge the timer, so log and let the next round retry.
      log.warn(`recovery sweep failed: ${error.message}`)
    } finally {
      recoverySweepInFlight = false
      const took = Date.now() - sweepStarted
      if (took >= SLOW_SYNC_READ_MS) log.warn?.(`recovery sweep read ${swept} viewed binding(s) in ${took}ms`)
    }
  }
  const recoveryTimer = automaticEdits && fetchViewing ? setInterval(() => { void recoverySweep() }, Math.max(250, Number(recoverySweepMs) || 1500)) : null
  recoveryTimer?.unref?.()

  function load() { try { return JSON.parse(fs.readFileSync(bindingsFile, 'utf8')) || {} } catch { return {} } }
  function save(value) {
    fs.mkdirSync(path.dirname(bindingsFile), { recursive: true })
    const pending = `${bindingsFile}.${process.pid}.tmp`
    fs.writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    fs.renameSync(pending, bindingsFile)
  }
  function records() {
    const all = load()
    for (const project of bindingGenerations.keys()) {
      if (!Object.hasOwn(all, project)) bindingGenerations.delete(project)
    }
    return Object.entries(all).map(([project, value]) => ({
      project, ...(typeof value === 'string' ? { sourceDir: value } : value),
      [bindingGeneration]: observeBinding(project, value),
    }))
  }
  function record(project) { return records().find(item => item.project === project) || null }

  function projectRemoteUrl(project, serverOverride = null, tokenOverride = undefined) {
    // A project bound with an explicit server pushes THERE. `--server` names the
    // server for that command, and the git remote is part of what that command
    // does -- it was governing the API call while the remote still came from the
    // daemon's own config, so `tlda project scratch --server <preview>` created
    // the project on the preview and pushed its content to the configured
    // server instead. The binding is where a project's other facts already live,
    // so this needs no new record.
    // AND AN EXPLICIT OVERRIDE WINS, because the binding does not exist yet at
    // the moment of the first push. `project link --server <host>` creates the
    // project on <host> and then pushes its history seed BEFORE `bindSource`
    // records anything, so this read found no binding, fell through to the
    // daemon's own server, and pushed to the wrong box:
    //
    //   Created markdown project "…"                        <- on the named server
    //   fatal: repository 'https://<daemon's server>/git/…'  <- seed push
    //           not found
    //
    // Measured against pic-dev on 2026-08-29. The link then fails outright, so
    // a classroom cannot be set up on a box that is not the daemon's default.
    // Threading the caller's server through the push is narrower than reordering
    // the link: `bindSource` deliberately runs after adoption is confirmed, so
    // that a failed link leaves nothing behind, and that ordering must not move.
    const bound = load()[project]
    const base = serverOverride || (bound && typeof bound === 'object' && bound.server) || server
    let remoteUrl = remoteUrlFor ? remoteUrlFor(project) : new URL(`/git/${encodeURIComponent(project)}`, base)
    // The daemon id is the username and it is always known; the token is the
    // password and may legitimately be empty. Both were attached only when a
    // token existed, so a tokenless server got NEITHER -- and `/git` requires
    // Basic credentials to exist before it will look at them, so git fell
    // through to prompting: `could not read Username for '…'`.
    //
    // This does not weaken anything. `validateToken` returns 'rw' for any token
    // only when gating is OFF, which is what a tokenless preview is; with gating
    // ON an empty password still fails the check and still 401s.
    // The per-call token override rides the same seam as the server override:
    // a gated-box daemon holds no RW token of its own, and without the
    // caller's credential the seed push builds a passwordless URL, prompts,
    // and dies with `could not read Password ... Device not configured`.
    // Undefined means the caller named none, so the daemon's own token
    // governs — the ordinary case is unchanged.
    const effectiveToken = tokenOverride === undefined ? token : tokenOverride
    if (remoteUrl instanceof URL) {
      remoteUrl.username = safeRefPart(daemonId)
      if (effectiveToken) remoteUrl.password = effectiveToken
    }
    return remoteUrl.toString()
  }

  async function configureProjectRemote(project, sourceDir, serverOverride = null, tokenOverride = undefined) {
    const remoteUrl = projectRemoteUrl(project, serverOverride, tokenOverride)
    const { stdout } = await execFile('git', ['remote'], { cwd: sourceDir, encoding: 'utf8' })
    const hasTransportRemote = stdout.split(/\r?\n/).includes('tlda')
    if (hasTransportRemote) {
      const current = await execFile('git', ['remote', 'get-url', 'tlda'], { cwd: sourceDir, encoding: 'utf8' })
      if (current.stdout.trim() === credentialFreeGitUrl(remoteUrl)) return remoteUrl
    }
    await writeGitConfiguration(sourceDir, ['remote', hasTransportRemote ? 'set-url' : 'add', 'tlda', remoteUrl])
    return remoteUrl
  }

  async function writeGitConfiguration(sourceDir, args) {
    try { await execFile('git', args, { cwd: sourceDir }) } catch (error) {
      error.gitConfigWriteFailed = true
      throw error
    }
  }

  async function ensureRepo(item) {
    fs.mkdirSync(item.sourceDir, { recursive: true })
    let initialized = false
    try { await execFile('git', ['rev-parse', '--git-dir'], { cwd: item.sourceDir }) } catch {
      await execFile('git', ['init', '-b', 'main'], { cwd: item.sourceDir })
      initialized = true
    }
    try {
      if (initialized) {
        await writeGitConfiguration(item.sourceDir, ['config', 'user.name', 'tlda source daemon'])
        await writeGitConfiguration(item.sourceDir, ['config', 'user.email', 'tlda@local'])
      }
      await configureProjectRemote(item.project, item.sourceDir)
    } catch (error) {
      if (!error.gitConfigWriteFailed) throw error
      // Configuration writes do not own watcher liveness. Preserve any lock,
      // report what failed, and keep installing the source watcher.
      let lockDescription
      try {
        const { stdout } = await execFile('git', ['rev-parse', '--git-path', 'config'], { cwd: item.sourceDir, encoding: 'utf8' })
        if (!stdout.trim()) throw new Error('Git did not identify its config path')
        const lockPath = `${path.resolve(item.sourceDir, stdout.trim())}.lock`
        try {
          const lock = await fs.promises.lstat(lockPath)
          lockDescription = `${lockPath}, age ${Math.max(0, Math.floor((Date.now() - lock.mtimeMs) / 1000))} seconds`
        } catch (probeError) {
          lockDescription = `${lockPath}, ${probeError.code === 'ENOENT' ? 'absent at observation' : `age unavailable: ${probeError.message}`}`
        }
      } catch (probeError) {
        lockDescription = `path and age unavailable: ${probeError.message}`
      }
      await reportSourceStartupWarning(item, `Git configuration failed: ${error.message}; config lock ${lockDescription}; continuing watcher startup`)
    }
    try { await installSandboxPush(item.sourceDir) } catch (error) {
      await reportSourceStartupWarning(item, `Sandbox branch push hook installation failed: ${error.message}; continuing watcher startup`)
    }
  }

  async function reportSourceStartupWarning(item, detail) {
    const observedAt = new Date().toISOString()
    const reason = `Project ${item.project} source startup warning at ${observedAt}: ${detail}`
    log.error?.(reason)
    try { await onSourceStartupWarning({ project: item.project, sourceDir: item.sourceDir, reason, observedAt }) }
    catch (reportError) { log.error?.(`${item.project}: source startup warning report failed: ${reportError.message}`) }
  }

  async function pushHistorySeed(project, repositoryDir, revision, serverOverride = null, tokenOverride = undefined, preserveRemote = false, pushKind = 'filtered', teaching = {}) {
    const ref = historySeedRef({ daemonId, revision })
    const startedAt = new Date().toISOString()
    const startedMono = performance.now()
    // The negotiation prime carries the unfiltered repository, just like a
    // source-owner seed. Give both the full-history budget and one pack thread.
    const fullHistory = preserveRemote || pushKind === 'prime'
    const timeout = fullHistory ? 900000 : 180000
    const oneShotUrl = projectRemoteUrl(project, serverOverride, tokenOverride)
    let pushStarted = false
    let outcome = 'error'
    let errorText = null
    recordSourceTiming('source-link-seed-push', { phase: 'start', project, revision, ref, pushKind, startedAt })
    try {
      // The caller's token is one-shot. The execution boundary moves it into
      // this child's environment; no caller credential reaches remote config.
      // Ordinary seed pushes still reconcile the stored transport URL.
      if (tokenOverride === undefined && !preserveRemote) {
        await configureProjectRemote(project, repositoryDir, serverOverride)
      }
      const pushArgs = fullHistory
        ? ['-c', 'pack.threads=1', 'push', oneShotUrl, `${revision}:${ref}`]
        : ['push', oneShotUrl, `${revision}:${ref}`]
      pushStarted = true
      await execFile('git', pushArgs, sourceOperationGitOptions(oneShotUrl, 'relink', teaching, {
        cwd: repositoryDir,
        encoding: 'utf8',
        timeout,
      }))
      outcome = 'pushed'
      return { project, ref, revision }
    } catch (error) {
      const detail = redactUrlCredentials(error?.message || String(error))
      errorText = `${project}: ${pushKind} history seed push failed at ${new Date().toISOString()} after ${Math.round(performance.now() - startedMono)}ms `
        + `(limit ${timeout}ms; killed ${error?.killed === true}; signal ${error?.signal ?? 'none'}; code ${error?.code ?? 'none'}). ${detail}`
      // A killed client can leave the immutable seed on the server. Read that
      // effect once; do not replay the push or treat a transport timeout as a
      // server refusal. A normal Git rejection remains a rejection. Adoption
      // still requires the server handler's separate confirmation afterward.
      if (pushStarted && (error?.killed || error?.signal || error?.outcomeUnknown || error?.code === 'ETIMEDOUT')) {
        try {
          const { stdout } = await execFile('git', ['ls-remote', '--refs', '--exit-code', oneShotUrl, ref], {
            cwd: repositoryDir, encoding: 'utf8', timeout: 15000,
          })
          const entries = stdout.trim().split(/\r?\n/).filter(Boolean)
          if (entries.length !== 1 || entries[0] !== `${revision}\t${ref}`) {
            throw new Error(`remote did not name ${revision} at ${ref}`)
          }
          outcome = 'confirmed-after-error'
          recordSourceTiming('source-link-seed-confirmation', { project, revision, ref, pushKind, observedAt: new Date().toISOString(), outcome })
          return { project, ref, revision }
        } catch (confirmationError) {
          errorText += ` Remote seed confirmation failed: ${redactUrlCredentials(confirmationError?.message || String(confirmationError))}`
        }
      }
      if (error && typeof error === 'object') error.message = errorText
      throw error
    } finally {
      recordSourceTiming('source-link-seed-push', { phase: 'end', project, revision, ref, pushKind, startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - startedMono, outcome, error: errorText })
    }
  }

  async function initialize(item, reservation) {
    await ensureRepo(item)
    assertCurrentStart(item, reservation)
    let runtime
    const sync = createProjectSync({
      sourceDir: item.sourceDir,
      quietMs,
      project: item.project,
      daemonId,
      bindingId: item.bindingId,
      remote: projectRemoteUrl(item.project),
      documentRoots: item.documentRoots || [],
      declaredOnlyRoots: item.declaredOnlyRoots || [],
      preserveAcceptedBuildTree,
      log,
      // sourceDir rides along because the members in `event` are project-relative
      // and the attribution lookup needs absolute paths.
      // No callback, no confirmation: a failed push then stays failed
      // (git-project-sync refuses to read a missing callback as admission).
      onSubmitted: onProposalSubmitted ? event => onProposalSubmitted({ project: item.project, sourceDir: item.sourceDir, ...event }) : null,
      // The commit-time actor stamp. Same lookup the post-push admission uses,
      // moved to where the commit is written so the answer travels with the
      // revision instead of beside it.
      resolveActor: typeof resolveProposalActor === 'function'
        ? (members, readContent) => resolveProposalActor({ project: item.project, sourceDir: item.sourceDir, members, readContent })
        : null,
      // The same records, consumed once the revision that committed them is
      // submitted, so they never credit another settle.
      settleActor: typeof settleProposalActor === 'function'
        ? (members, readContent, revision) => settleProposalActor({ project: item.project, sourceDir: item.sourceDir, members, readContent, revision })
        : null,
    })
    const watchedMembers = new Set()
    let watcher
    let indexWatcher
    // A settle driven by the file watcher has nobody at a terminal reading its
    // return value, so the documents it left out are said out loud instead,
    // once: the settle reports a drop only when its own edit touched it.
    const refusalsTold = createRefusalWindow(syncRefusalReminderMs)
    let reportedBranchRefusal = null
    let branchRefusalTimer = null
    let branchRefusalPending = null
    function cancelBranchRefusal() {
      if (branchRefusalTimer) clearTimeout(branchRefusalTimer)
      branchRefusalTimer = null
      branchRefusalPending = null
      reportedBranchRefusal = null
    }
    function watchBranchRefusal() {
      if (branchRefusalPending) return
      const pending = {}
      branchRefusalPending = pending
      const check = async () => {
        branchRefusalTimer = null
        if (!runtimeIsActive(runtime) || branchRefusalPending !== pending) return
        try {
          // Read only: a warning must not itself settle or change the checkout.
          const result = await sync.workBranchStatus()
          if (!runtimeIsActive(runtime) || branchRefusalPending !== pending) return
          if (result.ok) {
            // Back on its work branch: what the server says can change with
            // no save reaching it, so its readers are told to ask again.
            refusalsTold.clear()
            await noticeSyncChanged()
            if (branchRefusalPending === pending) cancelBranchRefusal()
            return
          }
          await reportSyncRefusal(result)
        } catch (error) {
          // Keep the source watcher alive: this read-only warning probe retries
          // on the next scheduled check below, without replaying a settle.
          log.warn(`${item.project}: sustained branch refusal could not be reported: ${error.message}`)
        }
        if (runtimeIsActive(runtime) && branchRefusalPending === pending) {
          branchRefusalTimer = setTimeout(() => { void check() }, branchRefusalAfterMs)
          branchRefusalTimer.unref?.()
        }
      }
      branchRefusalTimer = setTimeout(() => { void check() }, branchRefusalAfterMs)
      branchRefusalTimer.unref?.()
    }
    // The settle reports only the drops its own edit touched, so there is
    // nothing to remember here between settles or across a restart.
    async function reportDroppedDocuments(dropped = []) {
      if (!dropped.length) return
      await onDocumentsDropped({ project: item.project, sourceDir: item.sourceDir, dropped })
    }
    /**
     * Report a settle that was refused, once per distinct refusal.
     *
     * The reason string is `settle`'s, verbatim. Rewriting it here would be a
     * second place that has to know what a work branch is called, and the two
     * would drift -- so if a status has no reason, this reports the status
     * rather than inventing prose for it.
     */
    async function reportSyncRefusal(result) {
      // A newer refusal owns the condition now; an older branch probe must
      // neither overwrite it nor clear it when that branch later recovers.
      if (result.status !== 'not-on-work-branch') cancelBranchRefusal()
      // Whose save was refused is on the refused commit itself, as its
      // Tlda-Actor trailer. It is part of the signature so each saver hears
      // its own refusal: on 2026-11-10 prec-scribe's 22 refused settles were
      // deduplicated behind one notice that reached an owner address.
      const actor = await refusedActor(result.revision)
      const signature = `${result.status || 'unknown'}\n${result.head || ''}\n${result.reason || ''}\n${actor || ''}`
      // A parked checkout is a standing condition, not a new failed save every
      // half hour. Remember only its current signature until it changes or clears.
      // A fresh process re-announces once; the server tells an unchanged one
      // only once, by the stored notice (server/lib/sync-warning-notices.mjs).
      const standingBranch = result.status === 'not-on-work-branch' && syncRefusalReminderMs > 0
      if (standingBranch && reportedBranchRefusal === signature) return
      // Deduplicated, but not forever. The same refusal, unchanged for half
      // an hour, is a person still losing every save; one message at the
      // start of that is what a 2026-10-20 night of refused deck saves got,
      // and it went unseen. Say it again while it stays true.
      const now = Date.now()
      // The reminder interval is the manager's: 30 min for a person's badge,
      // where the same refusal repeated is noise; 0 for the source room, whose
      // editor status line must answer EVERY save. Measured 2026-10-21 after
      // deploying the room report: the first refusal (at room load) was told,
      // the person's own save a minute later hit the same refusal, was
      // deduplicated, and the editor stayed at "Syncing...".
      if (!standingBranch && !refusalsTold.shouldTell(signature, now)) return
      // A settle refusal overwrites whatever was visible, including a recovery
      // probe's: the visible refusal is no longer the probe's to clear.
      await onSyncRefused({
        project: item.project,
        sourceDir: item.sourceDir,
        status: result.status || 'unknown',
        head: result.head || null,
        revision: result.revision || null,
        workBranch: result.workBranch || null,
        reason: describeSyncRefusal({ project: item.project, sourceDir: item.sourceDir, result }),
        actor,
      })
      if (standingBranch) reportedBranchRefusal = signature
    }
    async function refusedActor(revision) {
      if (!revision) return null
      try {
        const { stdout } = await execFile('git', ['log', '-1', '--format=%B', revision], { cwd: item.sourceDir, encoding: 'utf8', timeout: 10000 })
        return parseActorTrailers(stdout).actor
      } catch { return null }
    }
    // Tells the server this checkout's sync state may have changed, so its
    // readers ask again (`daemon-sync-ok`, which carries no state; the server
    // computes the state). Sent where a refusal can stop being true without a
    // save reaching the server; an admitted save is announced by the server.
    async function noticeSyncChanged() {
      await onSyncChanged({ project: item.project, sourceDir: item.sourceDir })
    }
    async function refreshWatchedMembers() {
      const next = new Set((await sync.watchedMembers()).map(file => path.join(item.sourceDir, file)))
      watchedMembers.clear()
      for (const file of next) watchedMembers.add(file)
    }
    // Named so `start()` can run it once, below. It is the ONE settle path:
    // the watcher reaches it through the debouncer, and startup reaches it
    // directly. Nothing else should grow a second way in.
    // `fromEdit` says whether a PERSON's edit is what reached here. The watcher
    // path sets it; the startup sweep does not, and that distinction is the
    // difference between a useful warning and a flood.
    const settleEditCluster = async ({ fromEdit = false, trigger = 'watch', triggerFile = null } = {}) => {
      if (!runtimeIsActive(runtime)) return
      const rel = triggerFile ? path.relative(item.sourceDir, triggerFile).split(path.sep).join('/') : null
      log.info?.(`${item.project}: settle via ${trigger}${rel && !rel.startsWith('..') ? ` (${rel})` : ''}`)
      // Coalesce with the recovery sweep: while this settle runs, the tree is
      // still dirty, so a sweep that checked now would note the same content
      // and submit the same revision a second time. The sweep skips projects
      // with a settle in flight; a genuinely missed event has no settle
      // running, so recovery still catches it.
      runtime.settleInFlight = true
      try {
        // settle() reports failure two ways and only one of them was audible.
        // A THROW is logged below; a returned { ok: false } was dropped on the
        // floor. WrongHead, conflicted, merge-in-progress and empty-checkout all
        // take the second path, so a proposal could be rejected on every attempt
        // and leave no trace anywhere -- no log, no retry, no state change. That
        // silence is what made "in-app editing does nothing" cost hours to find.
        // Whatever reached here is the checkout's content, changed by a person
        // or an agent: an edit, whether the watcher saw it happen or the
        // startup and recovery sweeps found it afterwards. Sent as an unknown
        // operation, the server refuses it by design, so an edit made around
        // a restart stayed unpublished until someone edited again (2026-11-10,
        // a 125-line deck change from 23:01 UTC reached the server at 03:18
        // only by a manual rebuild; ~40 projects carried one).
        const result = await sync.editClusterSettled({ explicitOperation: 'edit' })
        if (!runtimeIsActive(runtime)) return
        if (result && result.ok === false) {
          if (result.status === 'not-on-work-branch') watchBranchRefusal()
          else cancelBranchRefusal()
          log.warn(`${item.project}: proposal not accepted: ${result.status || 'unknown'}`)
          // AND SAY IT WHERE A PERSON IS. The log line above is on the machine
          // and nowhere else, so the person edits, the daemon commits, their
          // tree goes clean, nothing errors, and the project never receives a
          // revision. Measured on testing 2026-08-29: 1702 such refusals across
          // 85 distinct projects, the newest minutes old, none of them visible
          // anywhere but this file.
          //
          // `settle` already composes the whole sentence -- project, the branch
          // this checkout is on, the managed branch it must be on, and the
          // command that fixes it -- so nothing is written here that the daemon
          // did not already know. It only stopped being silent.
          //
          // Deduplicated on purpose. This fires on EVERY settle, so reporting
          // each one would put thousands of messages in front of somebody,
          // which is a worse failure than the silence it replaces. The
          // signature is one string per distinct refusal.
          //
          // AND ONLY FOR AN ACTUAL EDIT. The first version of this reported
          // from the startup sweep too, which runs once per binding at daemon
          // start regardless of whether anybody touched anything. Measured the
          // moment it shipped: a single daemon restart put **42 messages** into
          // root's chat in 90 seconds, one per misconfigured binding on the
          // machine. That is the flood this warning exists to avoid being.
          //
          // The narrower rule is also the true one. The claim being made is
          // "the edit you just made did not reach the project" -- at startup
          // nobody made one, so there is nothing to say. A binding parked on
          // the wrong branch with no edits is not a person losing work; it is
          // an inventory question, and inventory does not belong in a chat.
          if (fromEdit) await reportSyncRefusal(result)
        }
        if (result?.ok) {
          cancelBranchRefusal()
          if (result.revision) await publishProjections(item.project, result.revision, { explicitOperation: 'edit' })
          refusalsTold.clear()
          runtime.headConflictTold = null
          // Nothing pushed, so no admission announces it: a refused checkout
          // that came right without new content (a resolved conflict) ends here.
          if (result.status === 'equal-tree') await noticeSyncChanged()
          await reportDroppedDocuments(result.dropped || [])
        }
        await refreshWatchedMembers()
      } catch (error) {
        // Keep the watcher live after a rejected proposal so a later member edit can repair it.
        log.warn(`${item.project}: proposal failed: ${error.message}`)
        // A THROWN failure is a refusal too, and it was the silent one. A settle
        // that threw ("accepted source names no build tree", a push that failed
        // and could not be reconciled) reached this line and nothing else: the
        // in-app editor stayed at "Syncing..." and the person at a checkout saw
        // nothing. Measured 2026-10-21 on the test copy of the multivariate
        // chapter: the room's save was refused three times in a minute and the
        // editor never said so. Same dedup and same channel as a returned
        // refusal, so it is said once, where a person is, and cleared the same
        // way when a settle succeeds.
        // The daemon is stopping: the edit stays in the tree, and the next
        // process's startup settle sends it. Reported as a refused save, it
        // outlived the restart on the index page (2026-11-11, 6½ hours).
        if (error?.code === 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE' && error.reason === 'closed') {
          log.info?.(`${item.project}: settle stopped by shutdown; the next start settles this edit`)
        } else if (fromEdit) {
          try {
            await reportSyncRefusal({ status: 'failed', reason: `${item.project}: your save was not published: ${error.message}` })
          } catch (reportError) {
            // Reporting is best effort: the save already failed and is logged
            // above; a broken report channel must not also stop the watcher.
            log.warn(`${item.project}: the refusal could not be reported: ${reportError?.message || reportError}`)
          }
        }
      } finally {
        runtime.settleInFlight = false
      }
    }
    const cluster = createEditClusterDebouncer({
      sourceDir: item.sourceDir,
      // The watcher path: a file actually changed, so a refusal here is somebody's
      // edit not reaching the project, and that is worth saying.
      onSettled: (info = {}) => settleEditCluster({ fromEdit: true, trigger: info.trigger || 'watch', triggerFile: info.file || null }),
    })
    const remoteBridge = item.remote ? createRemoteGitBridge({
      sourceDir: item.sourceDir,
      remote: item.remote,
      branch: item.branch || 'main',
      mode: item.mirrorMode === 'tlda-project' ? 'tlda-project' : 'branch',
      project: item.project,
      daemonId,
      onRemoteSettled: () => cluster.note(path.join(item.sourceDir, item.mainFile || '.')),
      onPublishFailed: onRemotePublishFailed,
      log,
      // The bridge fetches outside the checkout's serialized chain and merges
      // inside it, so a merge never runs beside a settle and a slow remote never
      // holds one up.
      withCheckout: operation => sync.withCheckout(operation),
    }) : null
    // The filter must be populated locally before the watcher is advertised:
    // an installed watcher with an empty filter would silently drop edits.
    await refreshWatchedMembers()
    let indexPath
    try {
      const resolved = await execFile('git', ['rev-parse', '--git-path', 'index'], { cwd: item.sourceDir, encoding: 'utf8', timeout: 10000 })
      if (!resolved.stdout.trim()) throw new Error(`${item.project}: Git returned no index path`)
      indexPath = path.resolve(item.sourceDir, resolved.stdout.trim())
    } catch (error) {
      cluster.close()
      throw error
    }
    // No await separates this check from watcher creation and insertion.
    // A removed reservation therefore cannot publish a runtime after teardown.
    try { assertCurrentStart(item, reservation) } catch (error) { cluster.close(); throw error }
    if (automaticEdits) try {
      watcher = createRuntimeSourceWatcher({
        sourceDir: item.sourceDir,
        watchedMembers,
        membersReady: () => watchedMembers.size > 0,
        note: file => cluster.note(file),
        discoverMembers: async files => {
          const found = await sync.discoverSourceMembers(files.map(file => path.relative(item.sourceDir, file)))
          return runtimeIsActive(runtime) ? found.map(file => path.join(item.sourceDir, file)) : []
        },
        onDiscoveryError: error => log.warn(`${item.project}: source membership discovery failed: ${error.message}`),
        watch,
      })
      watcher.on('error', error => log.warn(`${item.project}: source watcher failed: ${error.message}`))
      indexWatcher = createStagedIndexWatcher({
        indexPath,
        hasStagedChanges: async () => {
          try {
            await execFile('git', ['diff', '--cached', '--quiet', '--exit-code'], { cwd: item.sourceDir, encoding: 'utf8', timeout: 10000 })
            return false
          } catch (error) {
            if (error.code === 1) return true
            throw error
          }
        },
        onStaged: () => {
          if (runtimeIsActive(runtime)) cluster.note(watchedMembers.values().next().value
            || path.join(item.sourceDir, '__tlda_staged_index__'), 'index')
        },
      })
      indexWatcher.on('error', error => {
        if (!runtimeIsActive(runtime)) return
        log.warn(`${item.project}: staged source changes cannot be read or watched: ${error.message}`)
      })
    } catch (error) {
      cluster.close()
      watcher?.close()
      indexWatcher?.close()
      throw error
    }
    function startRemotePolling() {
      if (!runtimeIsActive(runtime) || !remoteBridge || runtime.remoteTimer) return
      runtime.remoteTimer = setInterval(
        () => {
          // One poll at a time: a slow or hung remote must not stack them up.
          if (!runtimeIsActive(runtime) || runtime.remotePollInFlight) return
          runtime.remotePollInFlight = true
          void withProjectOperation(item.project, () => remoteBridge.poll())
            .catch(error => log.warn(`${item.project}: remote Git poll failed: ${error.message}`))
            .finally(() => { runtime.remotePollInFlight = false })
        },
        Math.max(15, Number(item.pollSeconds) || 60) * 1000,
      )
      runtime.remoteTimer.unref?.()
    }
    // The refusal reporter and the sync notice ride on the runtime so the
    // recovery sweep can use the same paths a settle does.
    runtime = { item, sync, cluster, watcher, indexWatcher, remoteBridge, remoteTimer: null, remotePollInFlight: false, refreshWatchedMembers, settleInFlight: false, headConflictTold: null, reportSyncRefusal, noticeSyncChanged, cancelBranchRefusal, startRemotePolling, recoverStartup }
    runtimes.set(item.project, runtime)
    // Explicit room transactions can use the local runtime without publishing
    // its retained tree first. Ordinary startup runs this only after every
    // eligible binding has completed local registration.
    async function recoverStartup() {
      const startedAt = new Date().toISOString()
      const startedMono = performance.now()
      let revision = null
      let outcome = 'cancelled'
      let errorText = null
      try {
        recordSourceTiming('source-startup-recovery', { phase: 'start', project: item.project, bindingId: item.bindingId, revision, startedAt })
        if (!runtimeIsActive(runtime)) return runtime
        startRemotePolling()
        // A refused re-send must not stop the settle below: that settle is what
        // carries an edit made around the restart, and it was skipped whenever
        // recover() threw, which it did on every restart for a proposal the
        // server will never take. The refusal is still raised after it.
        let recoverError = null
        try {
          const recovered = await sync.recover({ explicitOperation: recoveryOperation })
          revision = recovered?.revision || null
        } catch (error) {
          recoverError = error
        }
        if (!runtimeIsActive(runtime)) return runtime
        await refreshWatchedMembers()
        if (!runtimeIsActive(runtime)) return runtime
        // Re-derive edits made while the daemon was down: they emitted no event
        // to this watcher and were never captured at localRef for recover(). The
        // ordinary settle compares trees and captures any outstanding edit. A
        // checkout unchanged since its last proposal has none: settling it
        // anyway cost every project a full settle on every daemon start.
        if (await sync.settledAtLastProposal?.()) log.info?.(`${item.project}: unchanged since its last proposal; no startup settle`)
        else await settleEditCluster({ trigger: 'startup' })
        if (recoverError) throw recoverError
        if (!runtimeIsActive(runtime)) return runtime
        if (remoteBridge) await withProjectOperation(item.project, () => remoteBridge.poll())
        outcome = 'returned'
        return runtime
      } catch (error) {
        outcome = error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'ERR_SOURCE_START_CANCELLED' ? 'cancelled' : 'error'
        errorText = redactUrlCredentials(error?.message || String(error))
        throw error
      } finally {
        recordSourceTiming('source-startup-recovery', { phase: 'end', project: item.project, bindingId: item.bindingId, revision, startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - startedMono, outcome, error: errorText })
      }
    }
    return runtime
  }

  function start(item, { prepareOnly = false, deferRemotePoll = false } = {}) {
    if (movingProjects.has(item.project)) return Promise.reject(new Error(`${item.project}: its checkout directory is being renamed`))
    if (closed || !bindingIsCurrent(item)) return Promise.reject(cancelledStart(item.project))
    if (item.sourceOwner) {
      return Promise.reject(new Error(`projection ${item.project} has no runtime; source owner ${item.sourceOwner} is the sole watcher`))
    }
    if (runtimes.has(item.project)) {
      const runtime = runtimes.get(item.project)
      if (Object.hasOwn(item, 'mainFile') && (item.mainFile ?? null) !== (runtime.item.mainFile ?? null)) {
        // The default document changed; the roots do not depend on it.
        runtime.item.mainFile = item.mainFile
      }
      return Promise.resolve(runtime)
    }
    let reservation = starts.get(item.project)
    if (!reservation) {
      reservation = {}
      starts.set(item.project, reservation)
      reservation.promise = Promise.resolve().then(() => initializeRepository(item, reservation))
      // An old completion must not remove a replacement project's reservation.
      const clear = () => { if (starts.get(item.project) === reservation) starts.delete(item.project) }
      reservation.promise.then(clear, clear)
    }
    return reservation.promise.then(async runtime => {
      if (!runtimeIsActive(runtime)) throw cancelledStart(item.project)
      if (!prepareOnly) return finishStartup(runtime)
      if (!deferRemotePoll) {
        runtime.startRemotePolling()
        if (runtime.remoteBridge) await withProjectOperation(item.project, () => runtime.remoteBridge.poll())
      }
      return runtime
    })
  }

  function checkoutIdentity(sourceDir) {
    const absolute = path.resolve(sourceDir)
    try { return fs.realpathSync(absolute) } catch (error) {
      if (error.code === 'ENOENT') return absolute
      throw error
    }
  }

  // Read-only, so link can refuse before creating a project or preparing history.
  // bindSource repeats the same check immediately before writing the binding.
  function assertCanBindSource(project, sourceDir, metadata = {}) {
    const absolute = path.resolve(sourceDir)
    const identity = checkoutIdentity(absolute)
    const all = load()
    const existing = all[project]
    if (existing && checkoutIdentity(typeof existing === 'string' ? existing : existing.sourceDir) !== identity) {
      throw new Error(`Project ${project} is already bound to another checkout`)
    }
    // AND THE CONVERSE, which was missing: one checkout carries one project.
    //
    // Skip, 2026-08-27: *"maybe let's just disallow that"* / *"like, just clone
    // right?"*
    //
    // A checkout stands on ONE work branch, and a project syncs only while its
    // own branch is checked out -- *"if you have a daemon-managed branch checked
    // out, it commits, and pushes, and all that shit. otherwise it doesn't."* So
    // of N projects sharing a directory, N-1 never sync, and the person is told
    // nothing: the edit commits, the tree is clean, and the only trace is a
    // `not-on-work-branch` line in a daemon log. Measured the day this was
    // added: 10 checkouts carried 27 projects, so at least 17 could not sync.
    //
    // Rejected at bind, which is the one place every route arrives -- the CLI,
    // the source room, and the server-side room manager all come through here.
    const taken = Object.entries(all).find(([name, value]) => name !== project
      && !(typeof value === 'object' && value.sourceOwner)
      && checkoutIdentity(typeof value === 'string' ? value : value.sourceDir) === identity)
    const sourceOwner = metadata.sourceOwner !== undefined
      ? metadata.sourceOwner
      : (existing && typeof existing === 'object' ? existing.sourceOwner : null)
    if (sourceOwner) {
      const owner = all[sourceOwner]
      if (!owner) throw new Error(`Source owner ${sourceOwner} is not bound on this daemon`)
      if (typeof owner === 'object' && owner.sourceOwner) {
        throw new Error(`Source owner ${sourceOwner} is itself a projection`)
      }
      if (checkoutIdentity(typeof owner === 'string' ? owner : owner.sourceDir) !== identity) {
        throw new Error(`Source owner ${sourceOwner} is bound to another checkout`)
      }
    } else if (taken) {
      throw new Error(`${absolute} is already the checkout for project ${taken[0]}. `
        + 'One checkout carries one project: clone the repository again and link '
        + `${project} to the new clone.`)
    }
    return { absolute, all, existing, sourceOwner }
  }

  function bindSource(project, sourceDir, metadata = {}) {
    const { absolute, all, existing, sourceOwner } = assertCanBindSource(project, sourceDir, metadata)
    if (sourceOwner && (!Array.isArray(metadata.documentRoots) || metadata.documentRoots.length === 0)) {
      throw new Error(`Projection ${project} must declare at least one document root`)
    }
    const prior = existing && typeof existing === 'object' ? existing : {}
    const definedMetadata = Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined))
    const value = { ...prior, sourceDir: absolute, bindingId: prior.bindingId || bindingId(project, absolute), ...definedMetadata }
    all[project] = value
    save(all)
    const previousGeneration = bindingGenerations.get(project)
    const generation = observeBinding(project, value)
    if (previousGeneration !== generation) starts.delete(project)
    const runtime = runtimes.get(project)
    if (runtime) {
      runtime.cancelBranchRefusal()
      Object.assign(runtime.item, value)
      runtime.item[bindingGeneration] = generation
      runtime.sync.setDocumentRoots(value.documentRoots || [])
      runtime.sync.setDeclaredOnlyRoots?.(value.declaredOnlyRoots || [])
    }
    // A binding change resets the recovery-probe backoff timing, so the next
    // sweep re-probes promptly instead of waiting out a window computed for
    // the old binding. The failure record itself stands: an identical failure
    // on re-probe is a repeat, not a new observation, and stays silent.
    const probeFailure = recoveryProbeFailures.get(project)
    if (probeFailure) probeFailure.nextProbeAt = 0
    return { linked: !existing, project, ...value }
  }

  function unbindSource(project, sourceDir = null) {
    const all = load()
    const existing = all[project]
    if (!existing) return { unlinked: false }
    const projections = Object.entries(all).filter(([, value]) => typeof value === 'object' && value.sourceOwner === project)
    if (projections.length) {
      throw new Error(`Project ${project} still owns projection${projections.length === 1 ? '' : 's'} ${projections.map(([name]) => name).join(', ')}`)
    }
    const existingDir = typeof existing === 'string' ? existing : existing.sourceDir
    if (sourceDir && path.resolve(sourceDir) !== path.resolve(existingDir)) throw new Error(`Project ${project} is bound to ${existingDir}`)
    const runtime = runtimes.get(project)
    bindingGenerations.delete(project)
    starts.delete(project)
    runtimes.delete(project)
    runtime?.cancelBranchRefusal()
    runtime?.cluster.close()
    runtime?.indexWatcher?.close()
    runtime?.watcher?.close()
    if (runtime?.remoteTimer) clearInterval(runtime.remoteTimer)
    recoveryProbeFailures.delete(project)
    delete all[project]
    save(all)
    return { unlinked: true, project, sourceDir: existingDir }
  }

  async function renameDirectory(project, directoryName, { onMoved = null, destinationDir = null } = {}) {
    if (destinationDir !== null && (typeof destinationDir !== 'string' || !path.isAbsolute(destinationDir)
      || destinationDir !== destinationDir.trim() || destinationDir.includes('\0') || directoryName)) {
      throw new Error('A move requires one absolute destination directory, without a directory name')
    }
    if (destinationDir === null && (typeof directoryName !== 'string' || !directoryName.trim() || directoryName !== directoryName.trim()
      || directoryName === '.' || directoryName === '..' || /[/\\\0]/.test(directoryName))) {
      throw new Error('Directory name must be a single non-empty name without slashes')
    }
    const item = record(project)
    if (!item) throw new Error(`${project}: no linked checkout on this machine`)
    if (item.sourceOwner) throw new Error(`${project}: its checkout belongs to ${item.sourceOwner}; rename that project’s directory`)
    const from = await fs.promises.realpath(item.sourceDir)
    const to = destinationDir === null ? path.join(path.dirname(from), directoryName) : path.resolve(destinationDir)
    if (from === to) return { renamed: false, project, sourceDir: from }
    try {
      await fs.promises.lstat(to)
      throw new Error(`Cannot rename ${from} to ${to}: destination already exists`)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const all = load()
    const current = all[project]
    if (!current || checkoutIdentity(typeof current === 'string' ? current : current.sourceDir) !== from) {
      throw new Error(`${project}: checkout binding changed; directory ${from} was not renamed`)
    }
    const affected = records().filter(binding => {
      const relative = path.relative(from, checkoutIdentity(binding.sourceDir))
      return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
    })
    const destinations = new Map(affected.map(binding => [binding.project,
      path.join(to, path.relative(from, checkoutIdentity(binding.sourceDir)))]))
    for (const binding of affected) {
      const runtime = runtimes.get(binding.project)
      if (runtime?.startupRecovery) await runtime.startupRecovery.catch(() => {})
      if (movingProjects.has(binding.project) || projectOperations.has(binding.project) || starts.has(binding.project) || runtime?.settleInFlight || runtime?.startupRecovery || runtime?.cluster.state().mirrorDepth) {
        throw new Error(`${binding.project}: source synchronization is busy; directory ${from} was not renamed. Try again after synchronization finishes.`)
      }
    }
    for (const binding of affected) movingProjects.add(binding.project)
    const move = async (source, destination) => {
      const git = await fs.promises.stat(path.join(source, '.git'))
      if (git.isFile()) await rawExecFile('git', ['worktree', 'move', source, destination], { cwd: source })
      else {
        const { stdout } = await rawExecFile('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: source, encoding: 'utf8' })
        const worktrees = stdout.split('\0').filter(field => field.startsWith('worktree '))
          .map(field => field.slice('worktree '.length)).filter(directory => directory !== source)
          .map(directory => {
            const relative = path.relative(source, directory)
            return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
              ? path.join(destination, relative) : directory
          })
        await fs.promises.rename(source, destination)
        try { await rawExecFile('git', ['worktree', 'repair', ...worktrees], { cwd: destination }) }
        catch (error) {
          await fs.promises.rename(destination, source)
          await rawExecFile('git', ['worktree', 'repair'], { cwd: source })
          throw error
        }
      }
    }
    let moved = false
    let moveError = null
    try {
      for (const binding of affected) {
        const runtime = runtimes.get(binding.project)
        runtimes.delete(binding.project)
        bindingGenerations.delete(binding.project)
        runtime?.cancelBranchRefusal()
        runtime?.cluster.close()
        runtime?.indexWatcher?.close()
        await runtime?.watcher?.close()
        if (runtime?.remoteTimer) clearInterval(runtime.remoteTimer)
      }
      await move(from, to)
      moved = true
      const next = { ...all }
      for (const binding of affected) {
        const previous = all[binding.project]
        next[binding.project] = {
          ...(typeof previous === 'string' ? {} : previous),
          sourceDir: destinations.get(binding.project),
        }
      }
      let restoreAgentDirectories = null
      try {
        if (!isDeepStrictEqual(load(), all)) throw new Error('Source bindings changed during the directory move; retry the rename')
        restoreAgentDirectories = onMoved?.()
        save(next)
      } catch (error) {
        const failures = [error]
        try { restoreAgentDirectories?.() } catch (restoreError) { failures.push(restoreError) }
        try { await move(to, from); moved = false } catch (restoreError) { failures.push(restoreError) }
        if (failures.length > 1) throw new AggregateError(failures, `${project}: rename failed and rollback was incomplete; directory is ${moved ? to : from}: ${failures.map(failure => failure.message).join('; ')}`)
        throw error
      }
    } catch (error) {
      moveError = error
      throw error
    } finally {
      for (const binding of affected) movingProjects.delete(binding.project)
      // Restart at the binding's current path, including after a refused move.
      const restartFailures = []
      for (const binding of affected) {
        const current = record(binding.project)
        if (!current || current.sourceOwner) continue
        try {
          if (!(await fs.promises.stat(current.sourceDir)).isDirectory()) throw new Error('checkout directory is absent')
          const runtime = await start(current, { prepareOnly: true, deferRemotePoll: true })
          void finishStartup(runtime).catch(error => reportSourceStartupWarning(runtime.item, error.message))
        } catch (error) {
          restartFailures.push(new Error(`${binding.project} at ${current.sourceDir}: ${error.message}`, { cause: error }))
        }
      }
      if (restartFailures.length) throw new AggregateError(
        [...(moveError ? [moveError] : []), ...restartFailures],
        `${project}: directory ${moved ? `was renamed to ${to}` : `remains at ${from}`}, but source watching could not restart for ${restartFailures.map(error => error.message).join('; ')}`,
      )
    }
    return { renamed: true, project, previousSourceDir: from, sourceDir: to, projects: affected.map(binding => binding.project) }
  }

  // The daemon side of a project rename: this checkout's refs, work branch,
  // `tlda` remote and binding key move to the new name (see
  // project-name-rename.mjs). A busy runtime refuses it; an idle one is
  // stopped, and started again under the new name afterwards, whether or not
  // the rename finished. Re-running after a stop finishes the rename, so
  // either name finds the binding.
  async function renameProjectName(project, newName, { afterStep, bookItem = false } = {}) {
    const item = record(project) || record(newName)
    if (!item) throw new Error(`${project}: no linked checkout on this machine under "${project}" or "${newName}"`)
    if (item.sourceOwner) throw new Error(`${project}: its checkout belongs to ${item.sourceOwner}; it is renamed with that project`)
    const running = []
    for (const name of [project, newName]) {
      const runtime = runtimes.get(name)
      if (runtime?.startupRecovery) await runtime.startupRecovery.catch(() => {})
      const busy = [
        movingProjects.has(name) && 'its directory is moving',
        projectOperations.has(name) && 'a source operation is running',
        starts.has(name) && 'it is starting',
        runtime?.settleInFlight && 'a settle is in flight',
        runtime?.startupRecovery && 'startup recovery is running',
        runtime?.cluster.state().mirrorDepth && 'a mirror is being applied',
      ].filter(Boolean)
      if (busy.length) throw new Error(`${project} → ${newName} refused, nothing changed: ${name} is busy (${busy.join('; ')})`)
      if (runtime) running.push(name)
    }
    // A merge in progress is refused before the runtime is stopped; the
    // rename checks it again with everything else once it is.
    const merging = await rawExecFile('git', ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { cwd: item.sourceDir, encoding: 'utf8' })
      .then(({ stdout }) => stdout.trim(), () => null)
    if (merging) throw new Error(`${project} → ${newName} refused, nothing changed: a merge is in progress in ${item.sourceDir} (MERGE_HEAD ${merging})`)
    movingProjects.add(project); movingProjects.add(newName)
    let renameError = null
    try {
      for (const name of running) {
        const runtime = runtimes.get(name)
        runtimes.delete(name)
        bindingGenerations.delete(name)
        runtime.cancelBranchRefusal()
        runtime.cluster.close()
        runtime.indexWatcher?.close()
        await runtime.watcher?.close()
        if (runtime.remoteTimer) clearInterval(runtime.remoteTimer)
      }
      const serverOverride = item.server || null
      const itemGit = async (args, { env } = {}) => (await rawExecFile('git', args, { cwd: item.sourceDir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...(env ? { env } : {}) })).stdout
      // A book item's file rename is planned first, so its refusals come
      // before the name rename changes anything.
      const bookPlan = bookItem ? await planBookItemRename({ sourceDir: item.sourceDir, from: project, to: newName, git: itemGit }) : null
      const result = await renameLocalProjectName({
        sourceDir: item.sourceDir, from: project, to: newName,
        git: async args => (await rawExecFile('git', args, { cwd: item.sourceDir, encoding: 'utf8' })).stdout,
        readBindings: load, writeBindings: save,
        remoteUrl: projectRemoteUrl(newName, serverOverride), oldRemoteUrl: projectRemoteUrl(project, serverOverride),
        credentialFree: credentialFreeGitUrl, afterStep,
      })
      // A book item's name is its file's stem: the file and the book's
      // references to it move in one commit on the work branch, and the
      // binding's document root follows the file. The runtime started below
      // settles that commit as it settles any other.
      if (bookPlan) {
        result.bookItem = await applyBookItemRename(bookPlan, { git: itemGit, afterStep })
        const moved = result.bookItem.file
        const from = path.posix.join(path.posix.dirname(moved), `${project}.qmd`)
        const all = load()
        const binding = all[newName]
        const roots = binding?.documentRoots
        if (Array.isArray(roots) && roots.some(root => (typeof root === 'string' ? root : root?.path) === from)) {
          save({ ...all, [newName]: { ...binding, documentRoots: roots.map(root => typeof root === 'string'
            ? (root === from ? moved : root) : (root?.path === from ? { ...root, path: moved } : root)) } })
        }
      }
      // A sandbox remote gets the new branch and loses the old one, in the
      // background; the rename does not wait on it or fail with it.
      let sandbox
      try {
        sandbox = await followSandboxRename(item.sourceDir, `refs/heads/tlda/${safeRefPart(project)}`, `refs/heads/tlda/${safeRefPart(newName)}`)
      } catch (error) {
        log.warn(`${project} → ${newName}: the sandbox branch rename could not start: ${error.message}`)
        sandbox = { launched: false, error: error.message }
      }
      return { ...result, sandbox: { launched: Boolean(sandbox?.launched), ...(sandbox?.error ? { error: sandbox.error } : {}) } }
    } catch (error) {
      renameError = error
      throw error
    } finally {
      movingProjects.delete(project); movingProjects.delete(newName)
      if (running.length) {
        // Started again under whichever name the binding now carries.
        const current = record(newName) || record(project)
        try {
          const runtime = await start(current, { prepareOnly: true, deferRemotePoll: true })
          void finishStartup(runtime).catch(error => reportSourceStartupWarning(runtime.item, error.message))
        } catch (error) {
          const restart = new Error(`${project} → ${newName}: ${renameError ? `the rename stopped (${renameError.message})` : 'the checkout was renamed'}, but source watching could not restart for ${current.project} at ${current.sourceDir}: ${error.message}`, { cause: error })
          throw renameError ? new AggregateError([renameError, restart], restart.message) : restart
        }
      }
    }
  }

  async function sync(projects = [], { prepareOnly = false } = {}) {
    const startedAt = Date.now()
    const byName = new Map(projects.map(project => [project.name, project]))
    const failures = []
    // Worlds ownership still gates: a checkout mapped to another environment
    // is that daemon's, not ours. What no longer gates is presence in the
    // server's project list: a loader GET failure must not silently unwatch
    // a binding. Measured 2026-09-29: qtm285-book was omitted from every
    // welcome's list for 28 minutes and this `continue` left it with no
    // runtime, no watcher, and no line anywhere.
    const items = records().filter(item => !item.sourceOwner
      && (typeof ownsSourceDir !== 'function' || ownsSourceDir(item.sourceDir)))
    const prepared = []
    let next = 0
    // Recovery may wait on a remote push. Do not leave every later binding
    // unwatched behind it, or launch one Git recovery per binding at once.
    async function startNext() {
      while (next < items.length) {
        const item = items[next++]
        const project = byName.get(item.project)
        // The burst path (headChanged) already starts from the bindings file with
        // no server-membership check; sync() does the same now. Server metadata
        // only enriches: a binding without it starts from its local record, with
        // the record's own mainFile (if any) standing in for the server's.
        if (!project) {
          log.warn(`${item.project}: no server metadata in the project list — starting from the local binding`)
        }
        // Native room trees contain accepted source plus browser additions;
        // discover their documents from that tree. Restoring the server's old
        // root list here filters a newly created document out of its own save.
        // The server's record of a machine checkout's documents is the authority. A
        // binding whose roots differ (written by an older `project add`, or by
        // hand) takes the server's list, so the daemon cannot keep syncing a
        // document the server no longer has or miss one it does.
        let current = item
        const serverRoots = rootPaths(project?.documentRoots)
        if (!preserveAcceptedBuildTree && serverRoots.length && !samePaths(serverRoots, rootPaths(item.documentRoots))) {
          log.info?.(`${item.project}: document roots follow the server's record: ${serverRoots.join(', ')} (the binding had ${rootPaths(item.documentRoots).join(', ') || 'none'})`)
          bindSource(item.project, item.sourceDir, { documentRoots: project.documentRoots })
          current = { ...item, documentRoots: project.documentRoots }
        }
        try {
          const mainFile = project && Object.hasOwn(project, 'mainFile') ? project.mainFile : current.mainFile || null
          prepared.push(await start({ ...current, mainFile }, { prepareOnly: true, deferRemotePoll: !prepareOnly }))
        } catch (error) {
          if (error.code === 'ERR_SOURCE_START_CANCELLED') continue
          await reportSourceStartupWarning(item, `watcher initialization failed: ${error.message}`)
          failures.push(new Error(`${item.project}: ${error.message}`, { cause: error }))
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, items.length) }, () => startNext()))
    log.info?.(`source watcher registration completed: ${prepared.length}/${items.length} eligible bindings in ${Date.now() - startedAt}ms`)
    // No recovery, proposal admission or initial remote poll belongs ahead of
    // another binding's local watcher. The daemon already runs sync() in the
    // background; its promise still covers recovery failures and completion.
    if (!prepareOnly) {
      let recoveryNext = 0
      async function recoverNext() {
        while (recoveryNext < prepared.length) {
          const runtime = prepared[recoveryNext++]
          try { await finishStartup(runtime) } catch (error) {
            await reportSourceStartupWarning(runtime.item, `startup recovery failed: ${error.message}`)
            failures.push(new Error(`${runtime.item.project}: ${error.message}`, { cause: error }))
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, prepared.length) }, () => recoverNext()))
      log.info?.(`source startup recovery completed: ${prepared.length} bindings, ${failures.length} failures, ${Date.now() - startedAt}ms since registration began`)
    }
    if (failures.length) {
      const summary = failures.map(failure => failure.message).join('; ')
      throw new AggregateError(failures, `${failures.length} project Git sync binding${failures.length === 1 ? '' : 's'} failed: ${summary}`)
    }
  }

  async function headChanged(project, revision = null) {
    const item = record(project)
    if (!item) return { skipped: true, reason: 'not-bound' }
    if (item.sourceOwner) return { skipped: true, reason: 'projection-owned', sourceOwner: item.sourceOwner }
    // A cold source room must observe this head before publishing its retained
    // checkout. The room owner reconciles text after this mirror operation.
    const runtime = await start(item, { prepareOnly: preserveAcceptedBuildTree })
    if (!automaticEdits) {
      // Persisted room text includes genuine held drafts. Neither the open
      // cluster nor post-mirror dirt is permission to publish those bytes.
      const result = await withGitSlot(() => runtime.sync.headChanged(revision))
      await runtime.refreshWatchedMembers()
      await reportHeadConflict(runtime, project, result)
      return result
    }
    const result = await withGitSlot(() => runtime.cluster.serializeMirror(
      () => runtime.sync.headChanged(revision),
      // Ordinary settles capture tracked edits, including staged additions.
      // Keep missed-watch recovery without arming a settle solely for
      // untracked files that its git add -u will leave out.
      async () => Boolean((await execFile('git', ['status', '--porcelain', '-z', '--untracked-files=no'], { cwd: item.sourceDir, encoding: 'utf8' })).stdout),
    ))
    await runtime.refreshWatchedMembers()
    await reportHeadConflict(runtime, project, result)
    // The accepted head was merged into a checkout holding its own unaccepted
    // commit: that edit lost the race to another participant's and is now a
    // clean rebase of it. Propose it at once, through the one settle path, as
    // the in-app editor re-submits after a head change and as a WrongHead
    // push already does -- not on the person's next edit, which left it
    // unpublished and unannounced (docs/what-sync-owes.md B1, B3).
    const member = item.mainFile || item.documentRoots?.[0]
    if (result?.ok && result.status === 'merged' && member) runtime.cluster.note(path.join(item.sourceDir, member), 'head-merged')
    if (result?.ok && runtime.remoteBridge && revision) await runtime.remoteBridge.publish(revision)
    return result
  }

  /**
   * A new accepted head that cannot be merged into this checkout means the
   * checkout's own saved commit will never be accepted as it stands. The merge
   * attempt already composes the sentence; it used to be returned to a caller
   * that discarded it, so the person heard nothing until their checkout
   * changed again and a settle met the same conflict -- 19 minutes later on
   * 2026-12-01, and never if it did not change again. Said through the settle
   * path's own reporter, once per commit of this checkout: every later browser
   * edit is a new head, and one unresolved conflict is one message. A
   * successful settle, or a head that merges, clears it.
   */
  async function reportHeadConflict(runtime, project, result) {
    if (!result || result.ok !== false) {
      if (result?.ok) runtime.headConflictTold = null
      return
    }
    if (result.status !== 'conflicted' && result.status !== 'unrelated-histories') return
    const told = `${result.status}\n${result.revision || ''}`
    if (runtime.headConflictTold === told) return
    runtime.headConflictTold = told
    log.warn?.(`${project}: the accepted revision ${String(result.head || '').slice(0, 7)} cannot be merged into this checkout: ${result.status}`)
    try {
      await runtime.reportSyncRefusal(result)
    } catch (error) {
      log.warn?.(`${project}: the conflict could not be reported: ${error?.message || error}`)
    }
  }

  // `tlda project reline`: the work branch moves to a chosen commit and the
  // move is settled (git-project-sync's reline says why no server authority is
  // needed). The watched members follow the new tree.
  async function reline(project, options = {}) {
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    if (item.sourceOwner) return { ok: false, status: 'projection-owned', sourceOwner: item.sourceOwner, reason: `${project} is a projection of ${item.sourceOwner}; reline ${item.sourceOwner}` }
    const runtime = await start(item)
    const result = await withGitSlot(() => runtime.sync.reline(options))
    if (result?.status === 'relined') await runtime.refreshWatchedMembers()
    return result
  }

  async function pollRemote(project) {
    const item = record(project)
    if (!item) return { skipped: true, reason: 'not-bound' }
    if (item.sourceOwner) return { skipped: true, reason: 'projection-owned', sourceOwner: item.sourceOwner }
    const runtime = await start(item)
    return runtime.remoteBridge ? runtime.remoteBridge.poll() : { skipped: true, reason: 'not-remote-backed' }
  }

  /** Put a bound checkout on its work branch. Called at link; see git-project-sync. */
  async function standOnWorkBranch(project, options = {}) {
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    if (item.sourceOwner) throw new Error(`projection ${project} has no work branch; source owner ${item.sourceOwner} owns the checkout`)
    const runtime = await start(item)
    return runtime.sync.standOnWorkBranch(options)
  }

  async function submit(project, options = {}) {
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    if (item.sourceOwner) {
      const owner = record(item.sourceOwner)
      if (!owner) throw new Error(`source owner ${item.sourceOwner} is not bound on this daemon`)
      const ownerRuntime = await start(owner)
      const { serverOverride = null, tokenOverride = undefined, ...submitOptions } = options || {}
      const settled = await ownerRuntime.sync.submitCurrent(submitOptions)
      if (!settled?.ok || !settled.revision) return settled
      const results = await publishProjections(item.sourceOwner, settled.revision, {
        only: project, serverOverride, tokenOverride, explicitOperation: submitOptions.explicitOperation, teaching: submitOptions.teaching,
      })
      return results[project]
    }
    const runtime = await start(item)
    // A per-call server/token override is one-shot: the proposal push carries
    // it as a URL argument, never as a stored remote. The boundary is that
    // `initialize` fixes the sync's remote from the daemon's values, so a
    // caller-named server and credential must be rebuilt here per call.
    // Undefined with no server means the caller named none — the ordinary
    // daemon-owned push, unchanged.
    const { serverOverride = null, tokenOverride = undefined, ...submitOptions } = options || {}
    const pushTarget = tokenOverride === undefined && !serverOverride
      ? null
      : projectRemoteUrl(project, serverOverride, tokenOverride)
    const result = await runtime.sync.submitCurrent({ ...submitOptions, pushTarget })
    await runtime.refreshWatchedMembers()
    if (result?.ok && result.revision) {
      await publishProjections(project, result.revision, { serverOverride, tokenOverride, explicitOperation: submitOptions.explicitOperation, teaching: submitOptions.teaching })
    }
    return result
  }

  /**
   * Submit explicit room files as one atomic transaction.
   *
   * Unlike `submit`, which settles whatever the working tree holds, this takes
   * the requested bytes and runs baseline capture, candidate construction and
   * the push inside the sync's existing serialization — one transaction owner,
   * not a second. The caller holds the publication serialization across the
   * pin check and this call. No watcher settle is scheduled here: the submit
   * is synchronous and its revision is recorded, so the watcher's echo dedups.
   */
  async function submitRoomFiles(project, { files = [], deletedFiles = [], expectedRevision = undefined, hasExpectedRevision = false, canMaterialize = null, onMaterialized = null, materialize = true } = {}) {
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    if (item.sourceOwner) throw new Error(`projection ${project} has no room files; source owner ${item.sourceOwner} owns the checkout`)
    const startedAt = Date.now()
    const runtime = await start(item)
    const startedMs = Date.now() - startedAt
    const result = await runtime.sync.submitRoomFiles({ files, deletedFiles, expectedRevision, hasExpectedRevision, canMaterialize, onMaterialized, materialize })
    const submittedAt = Date.now()
    await runtime.refreshWatchedMembers()
    log.info?.(`[room-submit] ${project}: start ${startedMs}ms, submit ${submittedAt - startedAt - startedMs}ms, refresh watched members ${Date.now() - submittedAt}ms`)
    return result
  }

  async function publishProjections(sourceOwner, revision, { only = null, serverOverride = null, tokenOverride = undefined, explicitOperation = 'unknown', teaching = {} } = {}) {
    const projections = records().filter(item => item.sourceOwner === sourceOwner && (!only || item.project === only))
    const results = {}
    for (const item of projections) {
      const projection = createProjectSync({
        sourceDir: item.sourceDir,
        quietMs,
        project: item.project,
        daemonId,
        bindingId: item.bindingId,
        remote: projectRemoteUrl(item.project),
        documentRoots: item.documentRoots || [],
          log,
        // No callback, no confirmation: a failed push then stays failed
        // (git-project-sync refuses to read a missing callback as admission).
        onSubmitted: onProposalSubmitted ? event => onProposalSubmitted({ project: item.project, sourceDir: item.sourceDir, ...event }) : null,
        // A projection revision is derived from its owner's; the act is
        // recorded on the parent, so this stamp names the derivation rather
        // than re-running a lookup whose paths belong to another checkout.
        resolveActor: () => ({ unknown: 'projection-derived' }),
      })
      const pushTarget = tokenOverride === undefined && !serverOverride
        ? null
        : projectRemoteUrl(item.project, serverOverride, tokenOverride)
      // A projection has its own filtered history. The owner's settled commit
      // is source material for the next projection revision, not itself a
      // revision of the projection: after the first filtered publication it is
      // not a descendant of the projection head and exact publication correctly
      // refuses it as WrongHead. Fetch that head and parent the newly filtered
      // commit on both histories before publishing it.
      const acceptedParent = await projection.fetchHead(null, pushTarget)
      const projected = await projection.projectRevision(revision, { acceptedParent })
      const result = await projection.pushRevision(projected.commit, { exact: true, pushTarget, explicitOperation, teaching })
      if (!result?.ok) {
        throw new Error(`${item.project}: projection refused revision ${projected.commit}: ${result?.status || 'unknown'}`)
      }
      results[item.project] = result
    }
    return results
  }

  async function settleSourceOwner(project, options = {}) {
    const item = record(project)
    if (!item || item.sourceOwner) throw new Error(`${project} is not a source-owner binding`)
    const runtime = await start(item)
    return runtime.sync.submitCurrent(options)
  }

  /**
   * Publish a revision that already exists in the project's repository.
   *
   * `submit` publishes the working tree: it settles the edit cluster, commits
   * what is there, and pushes the commit it just made. That is the right thing
   * when someone has edited files, and the wrong thing when the revision to
   * publish is one git already holds -- because reaching it through `submit`
   * would first have to put it in the working tree, which means touching a
   * checkout that belongs to somebody else.
   *
   * This reads the commit out of the object database instead, so the working
   * tree, the branch, the index and the binding are all untouched, and a dirty
   * checkout is not an obstacle. `pushRevision` is the same call `submit` ends
   * at; the difference is only which revision it is handed.
   */
  async function publishRevision(project, revision, teaching = {}) {
    if (!revision) throw new Error('publishRevision requires a revision')
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    if (item.sourceOwner) throw new Error(`projection ${project} only publishes revisions settled by source owner ${item.sourceOwner}`)
    const runtime = await start(item)
    // Fail on a revision this repository does not hold, rather than pushing a
    // ref that resolves to something else. `^{commit}` is the load-bearing
    // part: without it a tag or a tree of the same name would satisfy the
    // check and then publish as something other than a commit.
    try {
      await execFile('git', ['cat-file', '-e', `${revision}^{commit}`], { cwd: item.sourceDir })
    } catch {
      throw new Error(`revision ${revision} is not present in the repository bound to ${project}`)
    }
    // `exact`: publish this commit or nothing. Without it the server's
    // ancestry rule turns a republication into a merge -- the accepted head
    // combined with the named revision, published as a commit nobody asked
    // for and authored as the checkout's owner. Measured on a real project
    // before this option existed.
    const result = await runtime.sync.pushRevision(revision, { forceRebuild: true, exact: true, explicitOperation: 'base-propagation', teaching })
    if (result?.status === 'WrongHead') {
      throw new Error(
        `refusing to publish ${revision.slice(0, 12)} for ${project}: the server's accepted head is ` +
        `${String(result.head).slice(0, 12)} and this revision does not descend from it. Nothing was published.`,
      )
    }
    return result
  }

  async function syncStateOf(project) {
    const runtime = runtimes.get(project)
    if (!runtime) return { state: 'unknown', reason: `${project} has no running sync on this daemon` }
    if (runtime.settleInFlight) return { state: 'saving' }
    return { state: 'read', ...(await runtime.sync.syncState()) }
  }

  // Every binding's sync state in one answer, so the index page asks each
  // daemon once instead of once per project. Four bindings at a time, and one
  // pass in flight however many readers ask while it runs.
  const syncStatesInflight = new Map()
  async function readSyncStates() {
    const started = Date.now()
    try { return await readSyncStatesUntimed() } finally {
      const took = Date.now() - started
      if (took >= SLOW_SYNC_READ_MS) log.warn?.(`source sync states read for ${runtimes.size} binding(s) in ${took}ms`)
    }
  }
  async function readSyncStatesUntimed() {
    const projects = [...runtimes.keys()]
    const states = {}
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, projects.length) }, async () => {
      while (next < projects.length) {
        const project = projects[next++]
        try { states[project] = await syncStateOf(project) } catch (error) {
          states[project] = { state: 'unknown', reason: `${project} could not be read: ${error?.message || error}` }
        }
      }
    }))
    return states
  }

  async function remoteOperation(project, operation, params = {}) {
    const item = record(project)
    if (!item) throw new Error(`project ${project} is not bound on this daemon`)
    // Whether this checkout holds content its project lacks, for the server's
    // health readers. Answered from git now; nothing records it. A settle in
    // flight is the tree changing under the reader, so it is reported as such.
    if (operation === 'sync-state') return syncStateOf(project)
    const remotes = createGitRemotes({
      sourceDir: item.sourceDir,
      run: (file, args, options) => {
        const network = args.some(arg => ['push', 'fetch', 'ls-remote'].includes(arg))
        if (network && args.includes('tlda')) {
          const authenticated = gitHttpInvocation(['fetch', projectRemoteUrl(project)], options)
          // Keep the remote name: fetching a URL instead would stop Git
          // updating this remote's tracking refs and applying its refspecs.
          return execFile(file, args, authenticated.options)
        }
        // User-managed remotes retain their own authentication and settings.
        return rawExecFile(file, args, options)
      },
    })
    if (operation === 'list') {
      const listed = (await remotes.list({ fetch: params.fetch === true })).filter(remote => remote.name !== 'tlda')
      const projectPart = safeRefPart(project)
      // The branch first, then the old ref. Not a fallback between two live
      // names: `ensureProjectBranch` promotes one to the other on the first
      // settle or recover of the process, and this listing runs without starting
      // a runtime, so it can be asked before that has happened -- and it stays
      // on the old name forever in a checkout whose promotion is blocked by a
      // branch called `tlda`. Reading only the new name would report no local
      // tip in both cases.
      const localTip = await remotes.resolveRef(`refs/heads/tlda/${projectPart}`)
        || await remotes.resolveRef(`refs/tlda/project/${projectPart}`)
        || await remotes.resolveRef(`refs/tlda/fetched/${projectPart}`)
      if (localTip) {
        const transport = (await remotes.list({ names: ['tlda'] }))[0]
        listed.push({
          name: 'tlda',
          url: transport?.url || null,
          kind: 'tlda',
          writable: false,
          branches: [{ name: project, commit: localTip, selected: false, writable: false }],
        })
      }
      return listed
    }
    if (operation === 'read-file') return remotes.readFile(params.revision, params.file)
    if (operation === 'read-checkout-markdown') {
      const file = String(params.file || '')
      if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..') || !/\.(md|markdown)$/i.test(file)) {
        throw new Error('a project-relative Markdown file is required')
      }
      const root = await fs.promises.realpath(item.sourceDir)
      const absolute = await fs.promises.realpath(path.join(root, file))
      if (!absolute.startsWith(`${root}${path.sep}`)) throw new Error('Markdown file is outside the bound checkout')
      return { file, content: await fs.promises.readFile(absolute, 'utf8') }
    }
    // Not a remote operation, and neither is `read-file` beside it. Both are
    // questions only the machine holding the checkout can answer, and this is
    // the route that reaches it. See docs/naming-errata.md.
    if (operation === 'repo-path') return remotes.repoPathFor(params.path)
    // Same class as `repo-path` beside it: only the machine holding the checkout
    // can stage a file, so the request comes here. Skip's ruling on the untracked
    // click — `git add` it, then open it live.
    if (operation === 'track-path') return remotes.trackPath(params.path)
    if (operation === 'adopt-document') {
      if (item.sourceOwner) throw new Error(`projection ${project} cannot adopt a checkout document`)
      // A link names its file relative to the project (`projectPath`); only
      // this machine knows where the checkout is, so it is resolved here and
      // must stay inside it, as `read-checkout-markdown` requires.
      let clicked = params.path
      if (params.projectPath !== undefined) {
        const file = String(params.projectPath || '')
        if (!file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
          throw new Error(`${project}: ${JSON.stringify(params.projectPath)} is not a project-relative path`)
        }
        const root = await fs.promises.realpath(item.sourceDir)
        clicked = await fs.promises.realpath(path.join(root, file))
        if (!clicked.startsWith(`${root}${path.sep}`)) throw new Error(`${project}: ${file} is outside the bound checkout`)
      }
      if (!/\.(md|markdown)$/i.test(String(clicked || ''))) {
        throw new Error(`${project}: clicked document is not Markdown`)
      }
      const tracked = await remotes.trackPath(clicked)
      if (!tracked.inRepo || !tracked.tracked || !tracked.path) {
        throw new Error(`${project}: could not stage clicked document ${params.path}`)
      }
      // The server's record of the project's roots is the authority, and the
      // binding follows it (see `sync`), so the adopted document is written
      // there first and the binding takes the list the server answers with.
      // Writing only the binding left the two disagreeing, and the next
      // metadata refresh would have taken the adopted document away again.
      const roots = record(project).documentRoots || []
      if (typeof addDocumentRoot === 'function') {
        // Send the addition, never this daemon's possibly stale full list.
        // Re-clicks also refresh the binding from the current server record.
        const declared = await addDocumentRoot({ project, path: tracked.path })
        if (!Array.isArray(declared) || !declared.some(root => (root.path || root) === tracked.path)) {
          throw new Error(`${project}: document addition did not confirm ${tracked.path}`)
        }
        bindSource(project, item.sourceDir, { documentRoots: declared })
      } else if (roots.length) {
        const priorRoots = documentRootsToDeclare({ existing: roots, projectExists: true })
        bindSource(project, item.sourceDir, { documentRoots: normalizeDocumentRoots([...priorRoots, tracked.path]) })
      }
      // A staged addition outside the old closure has no watcher event. The
      // click must submit it explicitly and return that transaction's result.
      // It is the author's edit, so it says so: the server refuses a source
      // push with no operation.
      const submission = await submit(project, { explicitOperation: 'edit' })
      return { ...tracked, submission }
    }
    if (params.name === 'tlda') throw new Error('The tlda transport remote is not a project remote')
    if (operation === 'add') return remotes.add(params.name, params.url)
    if (operation === 'delete') return remotes.delete(params.name)
    const branch = params.branch || await remotes.currentBranch()
    if (operation === 'pull') {
      // The fetch outside the checkout's serialized chain, the merge inside it,
      // as a remote poll does: never beside a settle of a running binding.
      await remotes.fetchBranch(params.name, branch)
      const runtime = runtimes.get(project)
      const merge = () => remotes.mergeFetched(params.name, branch)
      return runtime ? runtime.sync.withCheckout(merge) : merge()
    }
    if (operation === 'push') return remotes.push(params.name, branch, params.revision)
    if (operation === 'checkout') {
      // As the pull: the fetch outside the checkout's serialized chain, the
      // clean-tree check and the checkout inside it.
      await remotes.fetchBranch(params.name, branch)
      const runtime = runtimes.get(project)
      const checkout = () => remotes.checkoutFetched(params.name, branch, params.revision)
      const checkedOut = await (runtime ? runtime.sync.withCheckout(checkout) : checkout())
      const submission = await submit(project, { explicitOperation: 'edit' })
      return { ...checkedOut, submission }
    }
    throw new Error(`unsupported Git remote operation: ${operation || '(missing)'}`)
  }

  function sourceFileForAbsolutePath(filePath) {
    const matches = records().filter(item => !item.sourceOwner).flatMap(item => {
      const rel = path.relative(path.resolve(item.sourceDir), path.resolve(filePath))
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? [{ project: item.project, file: rel.split(path.sep).join('/') }] : []
    })
    return matches.length === 1 ? matches[0] : null
  }

  function queuePaths(project, paths = []) {
    if (!automaticEdits) throw new Error(`${project}: the source-room owner must submit reconciled file snapshots`)
    const runtime = runtimes.get(project)
    if (!runtime) throw new Error(`project ${project} is not watched on this daemon`)
    for (const rel of paths) runtime.cluster.note(path.join(runtime.item.sourceDir, rel))
    return { queued: paths.length }
  }

  async function closeAll() {
    closed = true
    starts.clear()
    bindingGenerations.clear()
    if (recoveryTimer) clearInterval(recoveryTimer)
    const closing = [...runtimes.values()]
    // Invalidate the entire batch before the first asynchronous watcher close.
    runtimes.clear()
    for (const runtime of closing) runtime.indexWatcher?.close()
    for (const runtime of closing) {
      runtime.cancelBranchRefusal()
      runtime.cluster.close()
      if (runtime.remoteTimer) clearInterval(runtime.remoteTimer)
      await runtime.watcher?.close()
    }
  }

  return {
    // The remote a push would use for a project. Readable because it is the
    // thing `--server` is meant to govern, so it is what a check about that
    // contract has to look at.
    projectRemoteUrl,
    assertCanBindSource,
    bindSource,
    unbindSource,
    renameDirectory,
    renameProjectName,
    sync,
    headChanged: (project, ...args) => withProjectOperation(project, () => headChanged(project, ...args)),
    pollRemote: (project, ...args) => withProjectOperation(project, () => pollRemote(project, ...args)),
    reline: (project, ...args) => withProjectOperation(project, () => reline(project, ...args)),
    standOnWorkBranch: (project, ...args) => withProjectOperation(project, () => standOnWorkBranch(project, ...args)),
    remoteOperation: (project, ...args) => withProjectOperation(project, () => remoteOperation(project, ...args)),
    syncStates: () => coalesceInflight(syncStatesInflight, 'all', readSyncStates),
    submit: (project, ...args) => withProjectOperation(project, () => submit(project, ...args)),
    submitRoomFiles: (project, ...args) => withProjectOperation(project, () => submitRoomFiles(project, ...args)),
    publishRevision: (project, ...args) => withProjectOperation(project, () => publishRevision(project, ...args)),
    settleSourceOwner: (project, ...args) => withProjectOperation(project, () => settleSourceOwner(project, ...args)),
    pushHistorySeed: (project, ...args) => withProjectOperation(project, () => pushHistorySeed(project, ...args)),
    queuePaths,
    sourceFileForAbsolutePath,
    getSourceDir: project => record(project)?.sourceDir || null,
    bindingStatus: (project, sourceDir) => {
      const existing = record(project)
      const alreadyLinked = Boolean(existing && checkoutIdentity(existing.sourceDir) === checkoutIdentity(sourceDir))
      return { linked: alreadyLinked, alreadyLinked, sourceDir: existing?.sourceDir || null, binding: existing }
    },
    bindingRecords: () => {
      const bindings = records()
      const parents = nearestEnclosingProjects(bindings.filter(binding => !binding.sourceOwner).map(binding => ({
        project: binding.project, sourceDir: path.resolve(binding.sourceDir),
      })))
      return bindings.map(binding => {
        if (binding.sourceOwner) return { ...binding, pickerParent: binding.sourceOwner }
        const candidates = parents.get(binding.project) || []
        // Equal-root bindings do not establish a unique parent.
        return candidates.length > 1 ? binding : { ...binding, pickerParent: candidates[0] || null }
      })
    },
    boundProjectNames: () => records().map(item => item.project),
    // Live answer to "does this binding have a runtime" — the read that did
    // not exist during the 2026-09-29 outage, when a skipped binding was
    // indistinguishable from a settled one in every surface. Backs the local
    // `project-source-status` RPC op; read-only, no settle, no push.
    watchedProjects: () => [...runtimes.values()].map(runtime => ({ project: runtime.item.project, sourceDir: runtime.item.sourceDir })),
    closeAll,
  }
}

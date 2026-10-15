#!/usr/bin/env node
/**
 * A build executor: the machine that renders, and nothing else.
 *
 * It accepts one job at a time from the server's remote build transport
 * (`createRemoteTransport` in server/lib/build-transport.mjs), materializes what
 * that job needs on its own disk, and runs `bin/build-worker.mjs` — the SAME
 * worker, forked by the SAME `createForkTransport`, so the render path here is
 * the render path on the app machine rather than a second copy of it that can
 * drift.
 *
 * WHAT IT DELIBERATELY CANNOT DO. It holds no projects directory of the
 * server's, no write credential, and no way to move a head. Its git credential
 * fetches and cannot push (`server/lib/git-http.mjs`). Its account of where its
 * build instance lives is discarded by the transport rather than trusted. Every
 * externally visible effect of a build still happens in the server process,
 * because the worker still ships them there as RPCs — this end only carries the
 * envelopes further.
 *
 * THE WORKSPACE IS A CACHE AND MUST STAY ONE. `<root>/<project>` persists
 * between builds and holds the previous render, the Quarto freeze and the
 * crossref indexes, so a chapter edit does not re-execute a book. It is used
 * only when the revision it was written for is still the server's published
 * head; anything else is discarded and the build runs cold. Deleting the whole
 * directory must produce a correct build, only slower — that is the property
 * that keeps this a cache rather than a second source of truth.
 *
 * AN EXECUTOR HOLDS TWO PIECES OF DURABLE STATE, NOT ONE, and the second is
 * easy to miss because nothing here creates it deliberately. The worker is
 * started with `projectsDir: ROOT`, so `initProjectStore(ROOT)` constructs a
 * `ProjectLifecycleStatusIndex` — a sqlite database — at ROOT level, one level
 * ABOVE the per-project cache this comment names. Its authority is the server;
 * this copy is incidental to the build path rather than something the executor
 * needs.
 *
 * **So the cold-start test deletes ROOT, not `<root>/<project>`.** Deleting only
 * the named cache would leave that index in place and prove a cold start that
 * never happened — a test passing while the state it aimed at survives.
 *
 *   TLDA_BUILD_EXECUTOR_TOKEN   shared secret the transport presents
 *   TLDA_BUILD_EXECUTOR_ROOT    workspace root (default ~/.cache/tlda-build-executor)
 *   TLDA_BUILD_EXECUTOR_PORT    default 7711
 *   TLDA_BUILD_EXECUTOR_HOST    interface to bind (default: every interface)
 *   TLDA_BUILD_EXECUTOR_RSYNC_PORT  rsync daemon port (default: PORT + 1)
 *
 * THE BIND ADDRESS IS A DEPLOYMENT PROPERTY, WHICH IS WHY IT IS SETTABLE AND
 * WHY ITS DEFAULT IS THE PERMISSIVE ONE. This process has no transport security
 * of its own: it is plaintext with a bearer token, so its confidentiality is
 * entirely the link's. Across a tailnet that is the accepted posture; on a
 * machine that also joins arbitrary networks it is not, and there the host must
 * be pinned. Defaulting to loopback instead would break the only thing this
 * process exists to do -- be reached from another machine -- so the default
 * stays open and the deployment narrows it.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, cpSync } from 'node:fs'
import lockfile from 'proper-lockfile'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { createForkTransport } from '../server/lib/build-transport.mjs'
import { UTILITY_BUILD_OS_PRIORITY, isSmallFileChange, priorityMode, smallUtilityHold } from '../server/lib/build-priority.mjs'
import { EXECUTOR_PROTOCOL_VERSION } from '../server/lib/build-executor-protocol.mjs'
import { createHandoff, rsyncDaemonModuleConfig } from '../server/lib/build-executor-handoff.mjs'
import { readBuildInfo } from '../server/lib/build-info.mjs'
import { CACHED_ITEMS, chunkCacheDirectories, levelsFor } from '../shared/compiler-cache-items.mjs'
import { run } from '../server/lib/build-executor-run.mjs'
import { createContinuousProfiler } from '../server/lib/continuous-profiler.mjs'

const TOKEN = process.env.TLDA_BUILD_EXECUTOR_TOKEN || ''
const ROOT = process.env.TLDA_BUILD_EXECUTOR_ROOT || join(homedir(), '.cache', 'tlda-build-executor')
const PORT = Number(process.env.TLDA_BUILD_EXECUTOR_PORT || 7711)
const HOST = process.env.TLDA_BUILD_EXECUTOR_HOST || ''
const RSYNC_PORT = Number(process.env.TLDA_BUILD_EXECUTOR_RSYNC_PORT || (PORT + 1))
const RSYNC_MODULE = 'instances'
const RSYNC_PARENT = join(ROOT, 'rsync-instances')
const RSYNC_CONF = join(ROOT, 'rsyncd.conf')
const RSYNC_SECRETS = join(ROOT, 'rsyncd.secrets')
const RSYNC_PIDFILE = join(ROOT, 'rsync-daemon.pid')
const BUILD_INFO = readBuildInfo(fileURLToPath(new URL('../server/build-info.json', import.meta.url)))
const REVISION = BUILD_INFO.ok ? BUILD_INFO.buildInfo.gitSha : null

if (!TOKEN) {
  console.error('[build-executor] TLDA_BUILD_EXECUTOR_TOKEN is required; refusing to run an unauthenticated executor')
  process.exit(1)
}

const continuousProfiler = createContinuousProfiler({ dir: join(ROOT, 'profiles', 'executor') })
continuousProfiler.start().catch(error => {
  console.error(`[profiler] build executor profiler failed to start: ${error?.message || error}`)
})

// What the workspace cache holds, and what the previous build wrote it for.
// The items are exactly the ones `materializeBuildInstance` seeds from, so this
// list and that one are the same set said twice — if they diverge, the seed
// silently stops carrying something and every build gets slower with nothing to
// read about it.
const SEED_MARKER = '.executor-seed.json'
const WORKSPACE_LOCKFILE = '.executor-fetch.lock'

/**
 * The rsync daemon serving build instances to the server.
 *
 * One static module over RSYNC_PARENT; workers' instances land inside it
 * (their TMPDIR points there), so no copy stands between the render and the
 * transfer. Auth is the shared executor secret — the same posture as the old
 * HTTP bearer check: any host may connect, only the secret reads. Read-only,
 * unlisted, serving nothing but instance trees.
 *
 * Supervised, not fire-and-forget. `--no-detach` keeps the daemon our direct
 * child so its death is observed (a daemon that dies mid-build must fail
 * transfers loudly, not hang them), and the pidfile reaps a daemon orphaned
 * by a crashed executor — otherwise the stale one holds the port and every
 * restart reports healthy with no transfer endpoint.
 *
 * A missing rsync binary (or a daemon that will not stay up) is a loud
 * warning, not a refusal to boot: co-located builds never touch rsync, and
 * refusing them over a network endpoint they do not use would be the wrong
 * dependency. `/health` reports `rsync: null`, and network builds fail fast
 * against that before rendering anything.
 */
const rsyncState = { child: null, alive: false }

function rsyncDaemonCommandLine(pid) {
  try {
    const probed = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    return probed.status === 0 ? (probed.stdout || '') : ''
  } catch {
    return ''
  }
}

function reapStaleRsyncDaemon() {
  if (!existsSync(RSYNC_PIDFILE)) return
  let pid = null
  try { pid = Number(readFileSync(RSYNC_PIDFILE, 'utf8').trim()) } catch { pid = null }
  rmSync(RSYNC_PIDFILE, { force: true })
  if (!Number.isInteger(pid) || pid <= 0) return
  let alive = false
  try { process.kill(pid, 0); alive = true } catch { alive = false }
  if (!alive) return
  if (!rsyncDaemonCommandLine(pid).includes(RSYNC_CONF)) {
    console.error(`[build-executor] pid ${pid} holds the rsync pidfile but is not our daemon; leaving it alone`)
    return
  }
  console.error(`[build-executor] reaping rsync daemon orphaned by a previous executor (pid ${pid})`)
  try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
}

function startRsyncDaemon() {
  mkdirSync(RSYNC_PARENT, { recursive: true })
  writeFileSync(RSYNC_CONF, rsyncDaemonModuleConfig({ module: RSYNC_MODULE, path: RSYNC_PARENT, secretsFile: RSYNC_SECRETS }))
  writeFileSync(RSYNC_SECRETS, `build:${TOKEN}\n`, { mode: 0o600 })
  reapStaleRsyncDaemon()
  const args = ['--daemon', '--no-detach', `--config=${RSYNC_CONF}`, `--port=${RSYNC_PORT}`]
  if (HOST) args.push(`--address=${HOST}`)
  let child
  try {
    child = spawn('rsync', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    console.error(`[build-executor] could not start rsync (network transfers unavailable; co-located builds unaffected): ${error.message}`)
    return
  }
  child.on('error', error => {
    console.error(`[build-executor] rsync daemon failed (network transfers unavailable; co-located builds unaffected): ${error.message}`)
    rsyncState.alive = false
  })
  const prefix = stream => stream.on('data', chunk => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim()) console.error(`[build-executor:rsync] ${line.trim()}`)
    }
  })
  if (child.stdout) prefix(child.stdout)
  if (child.stderr) prefix(child.stderr)
  child.on('exit', (code, signal) => {
    rsyncState.alive = false
    rsyncState.child = null
    console.error(`[build-executor] rsync daemon exited (code ${code}, signal ${signal}); network transfers fail until the executor restarts`)
  })
  rsyncState.child = child
  rsyncState.alive = true
  writeFileSync(RSYNC_PIDFILE, `${child.pid}\n`)
}

function stopRsyncDaemon() {
  const child = rsyncState.child
  rsyncState.child = null
  rsyncState.alive = false
  if (child && child.exitCode === null) {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
  }
  rmSync(RSYNC_PIDFILE, { force: true })
}

// A fatal signal does NOT run 'exit' listeners — the process dies from the
// signal without unwinding to them (measured: SIGTERM left both the daemon
// and the pidfile behind). So the signals that routinely stop this process
// stop the daemon first, then exit with the signal's conventional code, and
// the 'exit' listener below covers only process.exit() and natural returns.
// A SIGKILLed executor runs none of this, which is what the pidfile reap
// above is for.
for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
  process.on(signal, () => {
    stopRsyncDaemon()
    process.exit(code)
  })
}
process.on('exit', stopRsyncDaemon)

function readSeedMarker(projectWorkspace) {
  const path = join(projectWorkspace, SEED_MARKER)
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

// Serializes one workspace's pre-spawn preparation across concurrent
// same-project jobs: project record, cache reconcile, revision fetch. Two
// jobs fetching together collide inside git itself — each fetch reads
// refs/tlda/executor-building/<project>, and the loser's ref transaction
// fails `cannot lock ref ... is at <a> but expected <b>` (measured 32887,
// again on qtm285-book; reproduced at will with racing fetches). One
// fetcher at a time removes it. Workers render outside the lock on their
// own instances, so rendering stays fully parallel.
//
// A file lock rather than an in-process mutex, deliberately: it is correct
// whether one executor process or several share this ROOT, and that runtime
// fact is still open. It guards only the fetch, where staleness cannot
// corrupt — git ref updates are atomic and a fetch either lands or errors,
// so a reclaim-while-live overlap degrades to today's loud fetch failure
// (pre-spawn, retryable), never to torn state. A stolen holder still throws
// rather than proceeding past a section it no longer owns.
//
// Preparation only. This is not cache-lifetime exclusion: cache writeback
// keeps its existing unsynchronized path.
async function withFetchLock(projectWorkspace, fn) {
  let release = null
  let compromisedError = null
  try {
    release = await lockfile.lock(join(projectWorkspace, WORKSPACE_LOCKFILE), {
      realpath: false,
      stale: 120000,
      update: 15000,
      retries: { retries: 80, minTimeout: 250, maxTimeout: 2000 },
      onCompromised: (err) => { compromisedError = err },
    })
  } catch (e) {
    throw new Error(`Could not acquire the executor fetch lock for ${projectWorkspace}: ${e.message}`)
  }
  try {
    const result = await fn()
    if (compromisedError) throw compromisedError
    try {
      await release()
    } catch (releaseError) {
      // Loud, on the job: the section ran but this end cannot prove it
      // released, so the next waiter may stall to stale. Failing here is
      // honest about that; swallowing would report a clean prepare that the
      // next job experiences as a 120s hang.
      release = null
      throw new Error(`Executor fetch lock for ${projectWorkspace} failed to release: ${releaseError.message}`)
    }
    return result
  } catch (error) {
    if (release) {
      try {
        await release()
      } catch (releaseError) {
        // Loud beside the section's own error, never masking it: that error
        // already carries the job outcome.
        console.error(`[build-executor] fetch lock for ${projectWorkspace} failed to release during error handling: ${releaseError?.message || releaseError}`)
      }
    }
    throw error
  }
}

/**
 * Bring the workspace to a state the build can seed from, and say which.
 *
 * The decision is one comparison and it is deliberately not cleverer than that:
 * the cache is usable when it was written for the revision the server currently
 * publishes. Anything else — a first build, a build somewhere else since, a
 * publication that failed after this executor cached its tree — is a cold
 * build, which is correct and slower.
 */
function reconcileCache(projectWorkspace, publishedHead) {
  const marker = readSeedMarker(projectWorkspace)
  if (marker?.revision && publishedHead && marker.revision === publishedHead) {
    return { warm: true, reason: `cache holds ${publishedHead.slice(0, 12)}` }
  }
  // CLEARED AT BOTH LEVELS, symmetric with `cacheFromInstance`. That function
  // writes each item at whichever level the instance had it — `output` at the top,
  // `_freeze` and `.quarto/*` under `source/` where Quarto puts them — so
  // clearing only the top level would leave a stale `source/` cache from a
  // DIFFERENT revision in place while the marker says the cache is cold. A render
  // seeded from that is wrong rather than slow, which is the one failure mode
  // worth more than the whole optimisation.
  for (const item of CACHED_ITEMS) {
    for (const relative of levelsFor(item)) {
      rmSync(join(projectWorkspace, relative, item), { recursive: true, force: true })
    }
  }
  // And the per-document chunk caches, which `CACHED_ITEMS` cannot name. Stale
  // knitr entries are exactly the kind that reproduce an old computation under a
  // new revision's prose.
  for (const relative of chunkCacheDirectories(join(projectWorkspace, 'source'))) {
    rmSync(join(projectWorkspace, 'source', relative), { recursive: true, force: true })
  }
  rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
  return {
    warm: false,
    reason: marker?.revision
      ? `cache holds ${marker.revision.slice(0, 12)} but the published head is ${publishedHead ? publishedHead.slice(0, 12) : 'unset'}`
      : 'no cache',
  }
}

/**
 * Take the tree this build produced into the workspace cache.
 *
 * Done while the publish RPC is in flight rather than after it, because the
 * worker removes its instance as soon as the RPC settles. Caching a tree whose
 * publication then fails is harmless: the published head will not be this
 * revision, so `reconcileCache` discards it on the next build. That is the
 * whole reason the cache is keyed on the published head rather than on what
 * this executor believes it did.
 */
function cacheFromInstance(projectWorkspace, instanceProject, revision) {
  // Invalidate before replacing any bytes. A failed copy (for example ENOSPC)
  // must not leave the previous revision's marker certifying a partial tree.
  rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
  // THE LEVEL. `output` sits at `<instanceProject>/output`, but Quarto writes
  // `_freeze` and `.quarto/*` under the PROJECT ROOT, which is
  // `<instanceProject>/source` — `_quarto.yml` lives there. So reading every
  // item at the top level cached `output` and silently skipped every cache item,
  // which is why the seed found nothing to carry and `caches 0ms` survived the
  // seeding repair: nothing was ever handed back to seed FROM.
  //
  // Each item is taken from whichever level the instance actually has it at and
  // written to the same relative level, so a format whose cache sits at the top
  // is unchanged.
  for (const item of CACHED_ITEMS) {
    for (const relative of levelsFor(item)) {
      const from = join(instanceProject, relative, item)
      const to = join(projectWorkspace, relative, item)
      // ABSENCE IS REPRESENTED, not skipped. `continue` on a missing source left
      // the destination copy from an EARLIER build in place, so the cache could
      // hold an item this revision does not produce and the seed could not tell
      // the difference. Skip-on-absent and remove-on-absent are different
      // contracts; the cache must mirror the instance, so absent means removed.
      if (!existsSync(from)) {
        rmSync(to, { recursive: true, force: true })
        continue
      }
      rmSync(to, { recursive: true, force: true })
      mkdirSync(join(to, '..'), { recursive: true })
      cpSync(from, to, { recursive: true, verbatimSymlinks: true })
    }
  }
  // KNITR'S CHUNK CACHE, which `CACHED_ITEMS` cannot name: it is
  // `<stem>_cache/` beside each document and opt-in per document. Without it an
  // enabled `cache: true` buys nothing across builds, because the instance that
  // wrote it is destroyed. Enumerated from the instance's own source tree,
  // directories only.
  // MIRROR, not merge. Every chunk cache the workspace holds and the instance does
  // not is removed first, for the same reason as above: a cache this revision did
  // not produce must not survive to seed the next build.
  const produced = new Set(chunkCacheDirectories(join(instanceProject, 'source')))
  for (const stale of chunkCacheDirectories(join(projectWorkspace, 'source'))) {
    if (!produced.has(stale)) rmSync(join(projectWorkspace, 'source', stale), { recursive: true, force: true })
  }
  for (const relative of produced) {
    const from = join(instanceProject, 'source', relative)
    const to = join(projectWorkspace, 'source', relative)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
  }
  writeFileSync(join(projectWorkspace, SEED_MARKER), JSON.stringify({ version: 1, revision }))
}


async function materializeRevision(projectWorkspace, job) {
  const gitDir = join(projectWorkspace, '.source-lifecycle', 'git')
  if (!existsSync(join(gitDir, 'HEAD'))) {
    mkdirSync(gitDir, { recursive: true })
    await run('git', ['init', '--bare', '--quiet', gitDir])
  }
  if (!job.git?.url) throw new Error('the job carries no git endpoint, so this executor cannot fetch its revision')
  const remote = new URL(job.git.url)
  remote.username = encodeURIComponent(job.git.daemonId || 'build-executor')
  remote.password = encodeURIComponent(job.git.token || '')
  remote.pathname = `${remote.pathname.replace(/\/$/, '')}/git/${encodeURIComponent(job.name)}`
  // TWO FETCHES, and the second one is not belt-and-braces.
  //
  // The refs first: `head`, `isAncestor` and `diffRevisions` all read refs this
  // build did not name, and without them the render-relevance decision fails
  // into "render everything" on every build — a filter that always says yes,
  // which is the same as no filter.
  //
  // Then the revision ITSELF, by sha, because no ref points at it. Measured:
  // `acceptRevision` writes a commit and no ref, and the revision becomes
  // `refs/tlda/source/<project>` only when the build publishes it. The window a
  // build runs in is exactly the window in which its own revision is
  // unreferenced, so a ref fetch brings everything except the thing being built.
  // The server allows the sha fetch (see `allowFetchBySha` in
  // server/lib/git-http.mjs); a ref is written HERE, locally, so the object has
  // something holding it against this repository's own gc.
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', remote.toString(), '+refs/tlda/*:refs/tlda/*'])
  await run('git', [
    '--git-dir', gitDir, 'fetch', '--quiet', remote.toString(),
    `+${job.sourceRevision}:refs/tlda/executor-building/${encodeURIComponent(job.name)}`,
  ])
  const present = await run('git', ['--git-dir', gitDir, 'cat-file', '-t', job.sourceRevision]).catch(() => '')
  if (present.trim() !== 'commit') {
    throw new Error(`fetched ${job.name} from the server but revision ${job.sourceRevision} is not in the result`)
  }
}

// Files changed by one revision: the small-build signal. Returns -1
// (unknown, never small) when the revision has no parent or the diff
// fails for any reason — uncountable stays background.
async function changedFileCount(gitDir, revision) {
  try {
    const out = await run('git', ['--git-dir', gitDir, 'diff', '--name-only', `${revision}^`, revision])
    return out.split('\n').map(line => line.trim()).filter(Boolean).length
  } catch {
    return -1
  }
}

function handleJob(socket, frame) {
  const job = frame.job || {}
  const send = payload => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload)) }
  const projectWorkspace = join(ROOT, job.name)
  let handle = null
  // A promotion that lands before the worker spawns (fetch, cache reconcile)
  // applies AT spawn instead of being lost: the queue attempts only on a
  // viewed flip, so a dropped attempt would stick at the admission level.
  let pendingPriority = null
  // Set once the worker spawns when this job measured small (see below).
  // The server re-asserts its own lane after spawn; a background re-assertion
  // must not undo the measured utility choice, while a foreground promotion
  // (viewed) always applies. Holding utility errs toward the accepted
  // compromise, never toward escaping background, and lasts one job.
  let smallUtilityHeld = false
  socket.setBuildPriority = async value => {
    const decision = smallUtilityHold({ held: smallUtilityHeld, hasHandle: handle?.setPriority != null, value })
    if (decision === 'hold') {
      const held = { ok: true, remote: 'small-utility-hold', mode: 'utility' }
      console.log(`[build-executor] ${job.name}: scheduling class ${value} → ${JSON.stringify(held)}`)
      return held
    }
    if (decision === 'apply') {
      const outcome = await handle.setPriority(value)
      console.log(`[build-executor] ${job.name}: scheduling class ${value} → ${JSON.stringify(outcome)}`)
      return outcome
    }
    pendingPriority = value
    return { ok: true, remote: 'pending-spawn' }
  }

  const failFast = error => {
    send({ t: 'executor-error', error: error.message })
    send({ t: 'exit', code: 1, signal: null, output: error.message })
  }

  ;(async () => {
    if (frame.version !== EXECUTOR_PROTOCOL_VERSION) {
      throw new Error(`executor speaks protocol ${EXECUTOR_PROTOCOL_VERSION}, server sent ${frame.version}`)
    }
    if (!job.name || !job.sourceRevision) throw new Error('a job needs a project and a source revision')
    mkdirSync(projectWorkspace, { recursive: true })
    // Preparation runs under the fetch lock: concurrent same-project jobs
    // must not fetch together (git ref collision, above) or interleave the
    // record and reconcile writes. The worker spawns after release.
    let cache
    await withFetchLock(projectWorkspace, async () => {
      // The project record is the server's, and it arrives with the job rather
      // than being read out of a store this machine does not have.
      writeFileSync(join(projectWorkspace, 'project.json'), JSON.stringify(job.project, null, 2))
      cache = reconcileCache(projectWorkspace, job.publishedHead)
      await materializeRevision(projectWorkspace, job)
    })
    console.log(`[build-executor] ${job.name} ${job.sourceRevision.slice(0, 12)}: ${cache.warm ? 'warm' : 'cold'} — ${cache.reason}`)
    send({ t: 'accepted', warmCache: cache.warm })

    // How this build's instance crosses to the server — cloned into the
    // server-named staging when co-located, pulled over rsync otherwise.
    // One function, tested, rather than inline branches that can drift.
    const handleWorkerMessage = createHandoff({
      job,
      send,
      rsyncParent: RSYNC_PARENT,
      onCache: instanceProject => cacheFromInstance(projectWorkspace, instanceProject, job.sourceRevision),
    })
    // Small interactive builds may start at the utility rung instead of
    // background — full render speed with background etiquette (measured
    // 2026-10-07: utility 3.0–3.6s vs background 10.5–15.3s, same render).
    // Opt-in via TLDA_BUILD_UTILITY_SMALL=1; unset means today's behavior
    // exactly. Server-driven promotions (pendingPriority) always win. The
    // size signal is files changed by the built revision, counted in the
    // just-materialized git dir; anything uncountable stays background.
    const revisionFileCount = process.env.TLDA_BUILD_UTILITY_SMALL === '1'
      ? await changedFileCount(join(projectWorkspace, '.source-lifecycle', 'git'), job.sourceRevision)
      : -1
    const smallUtility = revisionFileCount >= 0
      && pendingPriority == null
      && isSmallFileChange(revisionFileCount)
      && (job.osPriority == null || priorityMode(job.osPriority) === 'background')
    handle = await createForkTransport().start(
      // The worker's temp sits under the rsync module, so its instance lands
      // where the daemon serves it. Co-located builds do not need it there —
      // the clone reads any path — but one location for both keeps the one
      // handoff honest about where instances live.
      { ...job, ...(pendingPriority != null ? { osPriority: pendingPriority } : smallUtility ? { osPriority: UTILITY_BUILD_OS_PRIORITY } : {}), projectsDir: ROOT, workerTmpRoot: RSYNC_PARENT },
      {
        onMessage(message, channel) {
          // The channel is this message's own and is needed synchronously
          // for the reply path; the handoff awaits the clone. Its known
          // failures already answer the RPC themselves — this catch is for
          // the bug-shaped remainder, which must still not leave the worker
          // to its own deadline.
          socket.workerChannel = channel
          handleWorkerMessage(message, channel).catch(error => {
            // Answered on this message's own worker channel, like the
            // handoff's known failures: the server drops executor-sent
            // rpc-results, so the socket is a black hole with a 240s
            // timer. Guarded, because a dead worker must not turn its own
            // failure reply into an unhandled rejection in this loop.
            console.error(`[build-executor] ${job.name}: handoff failed: ${error?.message || error}`)
            try {
              channel.send({ t: 'rpc-result', id: message.id, ok: false, error: `executor handoff failed: ${error?.message || error}` })
            } catch (sendError) {
              // Only a dead reply channel is tolerated: the worker is
              // already gone, the handoff error above is the record, and
              // there is no one left to answer. Anything else is a real bug
              // and keeps propagating instead of dying quietly in a reply
              // path.
              if (sendError?.code !== 'ERR_IPC_CHANNEL_CLOSED') throw sendError
              console.error(`[build-executor] ${job.name}: worker was already gone; handoff failure above went unanswered`)
            }
          })
        },
        onError(error) { send({ t: 'executor-error', error: error.message }) },
        onExit(code, signal, output) {
          send({ t: 'exit', code, signal, output })
        },
      },
    )
    socket.buildHandle = handle
    // Declare the hold only for a worker that actually started small: the
    // setBuildPriority handler above reads this flag.
    smallUtilityHeld = smallUtility
    console.log(`[build-executor] ${job.name}: worker ${handle.pid} initial scheduling → ${JSON.stringify(handle.initialPriorityOutcome)}`)
  })().catch(failFast)
}

const httpServer = createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(REVISION ? 200 : 503, { 'content-type': 'application/json' })
    // `rsync` is how the server reaches this end transfer endpoint — or null
    // when there is none, which fails network builds fast, before they render.
    res.end(JSON.stringify({
      ok: Boolean(REVISION),
      protocol: EXECUTOR_PROTOCOL_VERSION,
      revision: REVISION,
      root: ROOT,
      rsync: rsyncState.alive ? { port: RSYNC_PORT, module: RSYNC_MODULE } : null,
    }))
    return
  }
  res.writeHead(404).end('not found')
})

const wss = new WebSocketServer({ noServer: true })
httpServer.on('upgrade', (req, socket, head) => {
  if ((req.headers.authorization || '') !== `Bearer ${TOKEN}` || !/^\/build\b/.test(req.url || '')) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
})

wss.on('connection', socket => {
  socket.on('message', async raw => {
    let frame
    try { frame = JSON.parse(raw.toString('utf8')) } catch { return }
    if (frame.t === 'job') return handleJob(socket, frame)
    if (frame.t === 'cancel') return socket.buildHandle?.cancel?.()
    if (frame.t === 'setPriority') {
      const outcome = (await socket.setBuildPriority?.(frame.value)) || { ok: false, reason: 'no-build-handle' }
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ t: 'priority-result', id: frame.id, outcome }))
      return
    }
    // Everything else is the server answering the worker, and it goes straight
    // through: this end is a wire, not a participant in the protocol.
    socket.workerChannel?.send?.(frame)
  })
  socket.on('close', () => {
    // A server that went away leaves a render running for nothing. Killing the
    // worker's process group is what the fork transport's `cancel` does, and
    // the reason is the same: a build nobody is waiting for is a machine held.
    socket.buildHandle?.cancel?.()
  })
})

startRsyncDaemon()
const listenArgs = HOST ? [PORT, HOST] : [PORT]
httpServer.listen(...listenArgs, () => {
  console.log(`[build-executor] listening on ${HOST || 'every interface'}:${PORT}, workspace root ${ROOT}`)
  console.log(rsyncState.alive
    ? `[build-executor] rsync serving ${RSYNC_PARENT} as ${RSYNC_MODULE} on ${HOST || 'every interface'}:${RSYNC_PORT}`
    : '[build-executor] rsync unavailable; network transfers will fail fast, co-located builds unaffected')
})

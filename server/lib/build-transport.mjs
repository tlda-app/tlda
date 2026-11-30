import { execFile, fork, spawn } from 'child_process'
import { promisify } from 'node:util'
import { platform, setPriority as osSetPriority } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { WebSocket } from 'ws'
import { EXECUTOR_PATH_ARGUMENTS, EXECUTOR_PROTOCOL_VERSION, colocatedPublishStagePath, requireMatchingExecutorRevision } from './build-executor-protocol.mjs'
import { priorityMode } from './build-priority.mjs'
import { linkTree } from './tree-clone.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WORKER = join(__dirname, '..', '..', 'bin', 'build-worker.mjs')
const execFileAsync = promisify(execFile)

// Enough to carry a stack and the lines around it, bounded so a runaway worker
// cannot grow the server's memory by printing.
const OUTPUT_TAIL_BYTES = 16 * 1024

const RSYNC_SNAPSHOT_PREFIX = 'tlda-remote-instance-'
const COLOCATED_STAGE_PREFIX = 'tlda-colocated-stage-'
// Stagings kept per project as rsync seed bases. Three deep so a build that
// starts while rotation runs still finds a basis to checksum against.
const RSYNC_SNAPSHOTS_KEPT = 3
// Names carried on the transfer report line; the count is always exact.
const RSYNC_REPORT_NAMES = 20

/**
 * The executor's rsync address, validated before it is used.
 *
 * It travels as `{ instance: { name } }` on a path-bearing RPC and becomes a
 * path under the executor's rsync module. Containment only — no `..`, no
 * leading slash — because the address is executor-relative by construction
 * and anything else is a bug or tampering, not a transfer.
 */
export function assertSafeRsyncName(name) {
  if (typeof name !== 'string' || !name) throw new Error('the executor named no rsync address for its instance')
  if (name.startsWith('/') || name === '.' || name.startsWith('../') || name.includes('/../') || name.endsWith('/..')) {
    throw new Error(`the executor named an rsync address outside its module: ${name}`)
  }
  return name
}

/**
 * `--out-format=%n` output as a file list: one path per transferred file,
 * directories (trailing slash) and blanks dropped.
 */
export function parseRsyncFileList(output) {
  return String(output || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.endsWith('/'))
}

/**
 * The render scope the staged build logged, best-effort.
 *
 * Whatever the transfer shipped is read against this line
 * (`[qmd] render scope: changed=[...] incremental=[...]`), so a transfer
 * that moves files no render produced is visible where the transfer is
 * reported rather than discoverable only by diffing trees. Missing or
 * unparseable says so; the transfer list stands on its own either way.
 */
export function transferScopeLine(directory) {
  try {
    const log = readFileSync(join(directory, 'build.log'), 'utf8')
    const line = log.split('\n').find(candidate => candidate.includes('render scope:'))
    if (line) return line.slice(line.indexOf('render scope:'))
  } catch { /* an instance without a build log; the transfer list still stands */ }
  return 'scope unknown (no render scope in staged build.log)'
}

/**
 * Pull one instance over rsync into caller-owned staging.
 *
 * `rsync -az --checksum --delete` into a fresh staging seeded with hard links
 * to the previous one: byte-identical files never cross the wire no matter
 * what their mtimes say, changed files cross compressed (with rsync's
 * intra-file delta against the seeded copy), and files the new instance
 * dropped are deleted from the seeding. The trailing slashes are load-bearing
 * — content form, so the staging mirrors the instance rather than nesting it
 * one level down. The secret travels as RSYNC_PASSWORD, never on the command
 * line. Never `--inplace`: it would write changed files through their links
 * into the basis the next build seeds from.
 *
 * `--checksum` (not mtimes) is what makes the delta true. Every copy in the
 * build chain stamps fresh mtimes, so a timestamp delta would ship the whole
 * tree every build; checksums make unchanged mean byte-identical, at the
 * cost of both ends reading their own trees (local disk, seconds) instead of
 * the wire carrying them (minutes).
 *
 * A seed that vanishes mid-flight (rotation deleted the basis between the
 * lookup and the link) degrades to a whole transfer with one warning — the
 * seed is an optimization, and its absence must never fail a build.
 *
 * Resolves to the shipped file list (`--out-format=%n`, parsed). Rejects with
 * rsync's own words — stdout first, then stderr, because the daemon's
 * protocol errors (`@ERROR ... authentication failed`) arrive on stdout
 * while the client's own report goes to stderr.
 */
export async function runRsync({ host, port, module, name, directory, seedFrom, password, onSpawn }) {
  if (seedFrom) {
    try {
      await linkTree(seedFrom, directory)
    } catch (error) {
      // The seed is an optimization, not a precondition: without it the
      // transfer below still brings the whole tree, only slower.
      console.warn(`[build] rsync seed ${seedFrom} unavailable, transferring whole: ${error.message}`)
    }
  }
  return new Promise((resolve, reject) => {
    const args = ['-az', '--checksum', '--delete', '--out-format=%n']
    args.push(`rsync://build@${host}:${port}/${module}/${name}/`, `${directory}/`)
    let child
    try {
      child = spawn('rsync', args, { env: { ...process.env, RSYNC_PASSWORD: password } })
    } catch (error) {
      reject(new Error(`rsync is not available: ${error.message}`))
      return
    }
    onSpawn?.(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('error', error => reject(new Error(`rsync failed to run: ${error.message}`)))
    child.on('close', (code, signal) => {
      const detail = `${stdout.trim()}\n${stderr.trim()}`.trim().slice(-2000)
      if (code === 0) resolve(parseRsyncFileList(stdout))
      else if (signal) reject(new Error(`rsync was killed (${signal}): ${detail}`))
      else reject(new Error(`rsync of ${name} failed (exit ${code}): ${detail}`))
    })
  })
}

/**
 * ForkTransport — default transport. Forks bin/build-worker.mjs and maps IPC
 * messages to handler callbacks.
 *
 * IT KEEPS THE WORKER'S LAST OUTPUT, and that is not incidental. The worker's
 * stdout and stderr used to be `inherit`, so they went to the server process's
 * own output and nowhere else -- while `build.log` gets the queue's account of
 * the exit rather than the worker's. When a worker dies WITHOUT reporting a
 * failure first, those are not the same thing at all: the queue can only say
 * "exited with code 1", which is what it observed, and the reason lives in a
 * process log that rotates in minutes.
 *
 * Measured 2026-09-13: a worker exited 1 at 08:24:58Z, and by the time anyone
 * looked the process log only reached back to 08:33:30Z. The cause is
 * unrecoverable. Three people then reasoned from an exit code the observer had
 * manufactured, and a kernel OOM message from 21.8 hours earlier was nearly
 * served as tonight's explanation.
 *
 * So: still forwarded to the server's output, exactly as before, and also kept
 * as a bounded tail that the exit handler can attach to the failure it records.
 * ONE LIMIT, STATED RATHER THAN DISCOVERED: a process that exits the instant
 * after it prints can lose that write, because a hard `process.exit` does not
 * wait for a pipe to drain. Measured at one run in three while writing the test
 * for it. So the last line before a death is kept when the worker gets that far
 * and is not guaranteed -- which is still every line further than the nothing
 * this replaces.
 *
 * The signal is passed on for the same reason -- `exit 1` and SIGKILL are the
 * difference between a thrown error and the kernel reclaiming memory, and they
 * were indistinguishable from everything the reader could see.
 */
export function createForkTransport(workerPath = WORKER) {
  return {
  // Async so the initial scheduling class is applied BEFORE the build message
  // below: a background worker must already be backgrounded when its render
  // begins. Every caller awaits this (the queue in its drain, the executor at
  // spawn); the remote transport below stays synchronous and `await` covers it.
  async start(job, { onMessage, onError, onExit, onSpawn, prepareJob }) {
    let child
    let exited = false
    const tail = []
    let tailBytes = 0

    // Bounded from the front: the END of the output is what explains a death.
    const keep = chunk => {
      tail.push(chunk)
      tailBytes += chunk.length
      while (tailBytes > OUTPUT_TAIL_BYTES && tail.length > 1) tailBytes -= tail.shift().length
      // Dropping whole chunks cannot get under the bound when ONE chunk is
      // already over it -- stdout arrives in pieces up to 64 KB, so a worker
      // printing steadily delivers a single chunk four times this limit and the
      // loop above stops with `tail.length === 1` still holding all of it.
      // Measured: 65,526 bytes kept against a 16 KB bound, by the test written
      // to assert the bound, which had passed on a run that chunked differently.
      if (tailBytes > OUTPUT_TAIL_BYTES) {
        const trimmed = tail[0].subarray(tail[0].length - OUTPUT_TAIL_BYTES)
        tail.length = 0
        tail.push(trimmed)
        tailBytes = trimmed.length
      }
    }

    try {
      child = fork(workerPath, [], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          ...process.env,
          // The executor points its workers' temp under its rsync module so a
          // build instance lands where the daemon serves it — no copy between
          // the render and the transfer. Absent everywhere else (notably the
          // server's own fork, whose instances never cross a wire).
          ...(job.workerTmpRoot ? { TMPDIR: job.workerTmpRoot } : {}),
        },
      })
    } catch (e) {
      console.error(`[build-dispatch] failed to fork worker for ${job.name}: ${e.message}`)
      // Defer so start() returns before onExit fires — keeps _inFlight ordering safe.
      setImmediate(() => onExit(1, null, ''))
      return { cancel() {} }
    }

    // Forwarded as well as kept, so the server console shows exactly what it
    // showed under `inherit`. Capturing instead of forwarding would fix one
    // blindness by creating another.
    child.stdout?.on('data', chunk => { keep(chunk); process.stdout.write(chunk) })
    child.stderr?.on('data', chunk => { keep(chunk); process.stderr.write(chunk) })

    child.on('message', msg => onMessage(msg, { send: payload => child.send(payload) }))
    child.on('error', onError)
    child.on('exit', (code, signal) => {
      exited = true
      onExit(code, signal, Buffer.concat(tail).toString('utf8'))
    })
    // Async: taskpolicy and ps run off the event loop. Same order as the sync
    // version this replaces — group leader first, then the scanned members,
    // one at a time — and the same outcome shape, failures recorded per pid
    // rather than thrown.
    const setPriority = async value => {
      const mode = priorityMode(value)
      if (platform() !== 'darwin') {
        try {
          osSetPriority(child.pid, value)
          return { ok: true, mechanism: 'nice', mode }
        } catch (error) {
          return { ok: false, mechanism: 'nice', mode, reason: error?.code || error?.message || String(error) }
        }
      }

      // One reversible mechanism per rung: -b/-B for background, -c for the
      // utility middle rung. Unknown nonzero values keep the legacy
      // background meaning (see priorityMode), so existing producers behave
      // exactly as before. A utility clamp can only ever add restraint, never
      // remove background: transitions reuse the same -b/-B ops, and any
      // lingering clamp after a promotion errs toward etiquette at identical
      // measured speed (utility renders at foreground speed), never toward
      // escaping background. Workers are per-job, so residue dies with the
      // job regardless.
      const args = mode === 'background' ? ['-b']
        : mode === 'utility' ? ['-c', 'utility']
        : ['-B']
      const failures = []
      const applied = []
      const apply = async pid => {
        try {
          await execFileAsync('/usr/sbin/taskpolicy', [...args, '-p', String(pid)])
          applied.push(pid)
        } catch (error) {
          const stderr = error?.stderr
          const words = (typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '').trim().split('\n')[0]
          failures.push({ pid, reason: words || error?.status || error?.code || error?.message || String(error) })
        }
      }

      // Switch the group leader first. Any child spawned while the rest of the
      // group is walked inherits the target class instead of the old one.
      await apply(child.pid)
      try {
        const { stdout: rows } = await execFileAsync('ps', ['-axo', 'pid=,pgid='])
        const pids = rows.split('\n').map(line => line.trim().split(/\s+/).map(Number))
          .filter(([pid, pgid]) => Number.isInteger(pid) && pgid === child.pid && pid !== child.pid)
          .map(([pid]) => pid)
        for (const pid of pids) await apply(pid)
      } catch (error) {
        failures.push({ pid: 'group-scan', reason: error?.code || error?.message || String(error) })
      }
      return {
        ok: failures.length === 0,
        mechanism: 'taskpolicy',
        mode,
        applied,
        failures,
      }
    }

    let cancelled = false
    const handle = {
      pid: child.pid,
      cancel() {
        cancelled = true
        try { process.kill(-child.pid, 'SIGTERM') }
        catch (error) {
          if (error?.code !== 'ESRCH') throw error
        }
      },
      setPriority,
    }
    // Give the owner the cancellation handle before the first scheduling
    // await: process shutdown and socket close can occur during that await.
    onSpawn?.(handle)
    if (cancelled) return handle

    // The executor fetches/verifies while this fresh child's modules load.
    // Only the message below starts work, after preparation and priority setup.
    if (prepareJob) {
      try {
        job = await prepareJob()
      } catch (error) {
        handle.cancel()
        throw error
      }
      if (cancelled || exited) return handle
    }

    // Set the initial background class before the build message can start a
    // render. Foreground workers begin in the inherited normal class. Awaited,
    // not fired-and-forgotten: the worker must already be backgrounded when
    // its render begins.
    const initialPriority = Number(job.osPriority ?? 0)
    const initialPriorityOutcome = initialPriority > 0
      ? await setPriority(initialPriority)
      : { ok: true, mechanism: 'inherited', mode: 'foreground' }
    handle.initialPriorityOutcome = initialPriorityOutcome
    if (cancelled || exited) return handle
    if (initialPriorityOutcome.ok === false) {
      console.error(`[build-dispatch] failed to set initial scheduling class for ${job.name}: ${JSON.stringify(initialPriorityOutcome)}`)
    }

    child.send({
      t: 'build',
      name: job.name,
      kind: job.kind,
      sourceRevision: job.sourceRevision,
      // Sent wherever the revision is sent. A field the worker reads and the transport drops
      // is how `liveRoots` and `branch` were each lost on these lines.
      ...(job.buildTree ? { buildTree: job.buildTree } : {}),
      acceptSeq: job.acceptSeq,
      projectsDir: job.projectsDir,
      documentRoot: job.documentRoot,
      // Present when the dispatcher resolved them; absent from pre-rollout
      // senders, which the worker tolerates via its local journal read.
      ...(job.scopeHeads ? { scopeHeads: job.scopeHeads } : {}),
      // THE LIVE-ROOT SNAPSHOT, for the same reason and by the same route. This
      // list is an ALLOW-LIST: a field the dispatcher attaches to the job does
      // not reach the worker unless it is named here. The server resolved the
      // snapshot and put it on the job, the journal held it correctly, and it
      // was dropped on this line -- so a 43-root book reported "records no
      // live-root declaration" with the declaration sitting in the journal.
      // An empty array is meaningful (nothing live), so the test is for an
      // array rather than for truthiness.
      ...(Array.isArray(job.liveRoots) ? { liveRoots: job.liveRoots } : {}),
      // THE BRANCH, which was never sent. A retained artifact's identity is its
      // root AND its producing branch, and the worker fell back to `'main'` for
      // every build -- so two branches would have shared one artifact namespace
      // and each other's pages, which is the collision the per-branch design
      // exists to prevent. Found by checking that every field the worker reads
      // is actually sent, which is the check that would have caught `liveRoots`.
      branch: job.branch,
      ...(job.sourceSubmittedAt ? { sourceSubmittedAt: job.sourceSubmittedAt } : {}),
      ...(job.queuedAt ? { queuedAt: job.queuedAt } : {}),
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(Array.isArray(job.knitrCacheKept) ? { knitrCacheKept: job.knitrCacheKept } : {}),
    })

    return handle
  },
  }
}

export const ForkTransport = createForkTransport()

/**
 * Probe the executor's pre-connect health gate, retrying the whole gate as one
 * unit (fetch + status check + json parse + revision check) on a bounded
 * exponential backoff. Returns the parsed health body on success; throws the
 * LAST error unchanged on budget exhaustion so downstream failure strings are
 * byte-identical to the no-retry path.
 */
export async function checkExecutorHealthWithRetry({
  url, fetchImpl = fetch, expectedRevision,
  budgetMs = 45_000, baseDelayMs = 1_000,
  sleepImpl = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const started = Date.now()
  let attempt = 0
  for (;;) {
    try {
      const health = await fetchImpl(url)
      if (!health.ok) throw new Error(`build executor health returned HTTP ${health.status}`)
      const executor = await health.json()
      requireMatchingExecutorRevision(expectedRevision, executor.revision)
      return executor
    } catch (error) {
      const elapsed = Date.now() - started
      const delay = baseDelayMs * 2 ** attempt
      if (elapsed + delay > budgetMs) throw error
      attempt += 1
      await sleepImpl(delay)
    }
  }
}

/**
 * RemoteTransport — the same build, on a different machine.
 *
 * It satisfies the interface `createForkTransport` satisfies, and it carries the
 * worker's own envelopes, so `build-queue.mjs` and the dispatcher's relay cannot
 * tell which one delivered a message. What it replaces is not the protocol but
 * the assumption underneath it: that the process running the render can see the
 * server's filesystem.
 *
 * TWO THINGS CROSSED THAT BOUNDARY, and each gets its own answer.
 *
 * `projectsDir` is not sent at all. It named three different things the worker
 * needed — the project record, the revision store, and the previous build's
 * output to seed from — and a remote executor gets each one separately: the
 * record travels in the job, the revision is fetched over the server's existing
 * git-http route with a READ-ONLY credential, and the seed is the executor's own
 * cache of what it last built. A cold cache renders correctly and slowly; that
 * is the property that keeps it a cache rather than a second source of truth.
 *
 * `instanceProject` is a path, and a path from another machine is worse than
 * meaningless — it would let the executor name a directory for the server to
 * publish. So the executor's string is DISCARDED RATHER THAN VALIDATED. This
 * transport pulls the instance into a staging directory it chose itself and
 * substitutes that path into the message before `onMessage` sees it. An executor
 * has nothing to say about where the server reads.
 *
 * The pull is `rsync -az --checksum` from the executor's daemon module into
 * a fresh staging per build, seeded with hard links to the previous staging:
 * fresh so overlapping builds never share a tree, seeded so byte-identical
 * files never cross the wire. The tar-over-HTTP this replaces shipped ~1.5GB
 * per build with untar at 36 MB/s the slowest operation in the pipeline.
 *
 * Co-located (`colocated: true`) keeps that rule with the network removed.
 * The server names a fresh staging base in the job itself, on the
 * filesystem both ends share; for each publish RPC the executor clones the
 * instance into the directory both ends derive from that base and the RPC
 * id, and answers `staged: true`, and the server substitutes its OWN
 * derived path — never one it was told. Same trust, no transfer.
 *
 * What it still cannot do: publish. The head moves only inside
 * `publishBuildInstance` (build-dispatch.mjs), behind an ancestry check, in the
 * server process, called from the relay. The executor's whole reach is an
 * envelope that the server interprets.
 */
export function createRemoteTransport({
  executorUrl,
  token,
  git,
  stagingRoot,
  colocated = false,
  readProject,
  publishedHead,
  expectedRevision,
  connect = url => new WebSocket(url, { headers: { authorization: `Bearer ${token}` } }),
  fetchImpl = fetch,
  logError = console.error,
  cancelTimeoutMs = 30_000,
  healthRetryBudgetMs = 45_000,
  healthRetryBaseDelayMs = 1_000,
  sleepImpl = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (!executorUrl) throw new Error('a remote build transport requires an executor URL')
  if (typeof readProject !== 'function') throw new Error('a remote build transport requires readProject')
  if (!stagingRoot) throw new Error('a remote build transport requires stagingRoot')
  const httpUrl = executorUrl.replace(/^ws/, 'http').replace(/\/$/, '')
  const socketUrl = `${executorUrl.replace(/\/$/, '')}/build`
  const rsyncHost = new URL(executorUrl).hostname

  // Per-project rsync bases, newest-first, shared across builds: the previous
  // staging seeds the next transfer's checksums. Rotation deletes whole basis
  // trees unconditionally — a seeding in progress either linked already (its
  // inodes survive the basis's names) or falls back to a whole transfer with
  // one warning, so there is no flavor of sharing to protect.
  const rsyncSnapshots = new Map()
  let stagingSwept = false

  // Stagings orphaned by a crashed server process (or a previous boot) match
  // the live prefixes but belong to no build. Swept once per factory, before
  // the first staging of this process exists — synchronously between the
  // flag and the first mkdtemp, so no live tree can be listed. The first
  // build after a restart transfers whole (no basis); everything after it
  // deltas again.
  const sweepStaleStaging = () => {
    if (stagingSwept) return
    stagingSwept = true
    try {
      for (const entry of readdirSync(stagingRoot)) {
        if (entry.startsWith(RSYNC_SNAPSHOT_PREFIX) || entry.startsWith(COLOCATED_STAGE_PREFIX)) {
          rm(join(stagingRoot, entry), { recursive: true, force: true }).catch(() => {})
        }
      }
    } catch { /* missing or unreadable; the mkdir below reports honestly */ }
  }

  const snapshotBasisFor = (project) => {
    for (const dir of rsyncSnapshots.get(project) || []) {
      if (existsSync(dir)) return dir
    }
    return null
  }

  const recordRsyncSnapshot = (project, directory) => {
    const kept = [directory, ...(rsyncSnapshots.get(project) || [])].slice(0, RSYNC_SNAPSHOTS_KEPT)
    const dropped = [directory, ...(rsyncSnapshots.get(project) || [])].slice(RSYNC_SNAPSHOTS_KEPT)
    rsyncSnapshots.set(project, kept)
    for (const dir of dropped) rm(dir, { recursive: true, force: true }).catch(() => {})
  }

  return {
    start(job, { onMessage, onError, onExit }) {
      let socket = null
      let cancelled = false
      let finished = false
      let cancelTimer = null
      let nextPriorityRequestId = 1
      const priorityRequests = new Map()
      const staged = []

      // One exit, whatever killed the build. A transport that can fail while
      // connecting, while streaming and while tearing down has three ways to
      // leave the queue holding a slot forever, and the queue releases a slot
      // only here.
      //
      // THE STAGED TREES ARE DELETED HERE, AND THAT IS SAFE FOR A REASON THAT
      // LIVES IN ANOTHER FILE. `onExit` in build-queue.mjs does `await relays`,
      // so the queue finishes outstanding RPCs *after* this has already removed
      // what they read from — and because the socket's message handler is an
      // async function the emitter ignores, an `exit` frame can start being
      // processed while a publish is still in flight.
      //
      // It holds today because `bin/build-worker.mjs` does
      // `await callParent('publishBuildInstance', …)`: the worker blocks until
      // the server answers, so publication is complete before it exits. **A
      // fire-and-forget publish on the worker side would turn this into an
      // intermittent read of a deleted directory** — a corrupted publish roughly
      // one run in ten, in a file nobody editing the worker would think to open.
      //
      // `cancel()` does reach it: killing mid-publish removes the staged tree
      // while the relay is still copying. That is cancellation's semantics — a
      // half-publish — rather than a defect.
      //
      // Co-located, the staging is named before connecting (it travels in the
      // job) and NOT created: the executor's clone creates it, and `cloneTree`
      // refuses an existing destination — so a path that already exists is a
      // loud failure on the executor rather than a tree nested inside a
      // surprise. Named inside the async flow, never here: `start()` must not
      // throw synchronously (the queue calls it bare), so a mkdir failure
      // travels the same `.catch(fail)` as every other startup failure.
      let stagePath = null
      // The executor's transfer endpoint, learned from its own health body —
      // no port arithmetic in config, no second source of truth.
      let rsyncEndpoint = null
      // The rsync pull in flight, if any: killed on cancel and on settle so a
      // dead build leaves no orphan transfer writing into a removed tree.
      let rsyncChild = null
      const killRsync = () => {
        try { rsyncChild?.kill('SIGTERM') } catch { /* already gone */ }
      }
      const finish = (code, signal, output, exit = {}) => {
        if (finished) return
        finished = true
        killRsync()
        if (cancelTimer) {
          clearTimeout(cancelTimer)
          cancelTimer = null
        }
        for (const { resolve, timer } of priorityRequests.values()) {
          clearTimeout(timer)
          resolve({ ok: false, reason: 'executor-connection-ended' })
        }
        priorityRequests.clear()
        // Recorded rsync snapshots survive: they seed the next build's
        // transfer, and rotation (not teardown) owns deleting them.
        // Everything else staged here dies with the build.
        const snapshots = new Set([...rsyncSnapshots.values()].flat())
        // These removals GATE `onExit`, which is what writes the row's terminal
        // stamp, so they are inside the queue lifetime -- unlike the fire-and-forget
        // removals elsewhere in this file.
        const beforeStagedRemovalAt = Date.now()
        Promise.all(staged.map(dir => (
          snapshots.has(dir) ? null : rm(dir, { recursive: true, force: true }).catch(() => {})
        ))).then(() => {
          const elapsed = Date.now() - beforeStagedRemovalAt
          if (staged.length > 0) {
            console.log(`[build-transport] ${job.name}: staged cleanup phase completed in ${elapsed}ms before queue exit handling`)
          }
          return onExit(code, signal, output || '', exit)
        })
      }

      const fail = (message) => {
        onError?.(new Error(message))
        finish(1, null, message)
      }

      /**
       * Replace every path the executor named with one the server chose.
       *
       * AUDITED RATHER THAN GUESSED. The worker sends five RPCs, and exactly two
       * carry an argument the server then reads as a path on its own disk —
       * `publishBuildInstance` and `publishBuildDiagnostics`, listed in
       * EXECUTOR_PATH_ARGUMENTS. The staged reports that ride inside
       * `publishBuildInstance` carry `pageFiles`, `targets[].texBase`,
       * `targets[].mainFile` and `buildFiles`, and those are RELATIVE names —
       * project content that is identical from any machine, and that rewriting
       * would corrupt.
       */
      const localizePaths = async (message) => {
        const indices = EXECUTOR_PATH_ARGUMENTS[message.m]
        if (!indices || !Array.isArray(message.a)) return message
        if (message.staged) {
          // The executor filled the per-publish staging both ends derive
          // from the base this end named in the job. The path substituted is
          // the server's OWN derivation — never one it was told — so
          // co-location changes the transfer, not the trust. Each publish
          // lands in its own directory and each is torn down with the build.
          if (!stagePath) throw new Error(`executor reported staged for ${job.name} but this build named no staging`)
          const publishStagePath = colocatedPublishStagePath(stagePath, message.id)
          if (!existsSync(publishStagePath)) {
            throw new Error(`executor reported staged for ${job.name} but ${publishStagePath} does not exist`)
          }
          staged.push(publishStagePath)
          for (const index of indices) message.a[index] = publishStagePath
          return message
        }
        if (message.instance?.token) {
          throw new Error(`executor spoke the retired tar handoff for ${job.name}; refusing a transfer no code serves anymore`)
        }
        const name = message.instance?.name
        if (!name) {
          // A failed build can reach `publishBuildDiagnostics` with no instance
          // at all — every failure before materialization does. That is a real
          // case and its argument is already null, so there is nothing to pull
          // and nothing to substitute.
          for (const index of indices) if (message.a[index]) message.a[index] = null
          return message
        }
        assertSafeRsyncName(name)
        const directory = mkdtempSync(join(stagingRoot, RSYNC_SNAPSHOT_PREFIX))
        staged.push(directory)
        const basis = snapshotBasisFor(job.name)
        let shipped
        const transferStarted = Date.now()
        try {
          shipped = await runRsync({
            host: rsyncHost,
            port: rsyncEndpoint.port,
            module: rsyncEndpoint.module || 'instances',
            name,
            directory,
            seedFrom: basis,
            password: token,
            onSpawn: child => { rsyncChild = child },
          })
        } finally {
          rsyncChild = null
        }
        recordRsyncSnapshot(job.name, directory)
        // What crossed, in how long, against what the build said it rendered.
        // A transfer that moves files no render produced means something
        // upstream is dirtying the tree, and this line is where that shows.
        const scope = transferScopeLine(directory)
        const shown = shipped.slice(0, RSYNC_REPORT_NAMES).join(', ')
        const more = shipped.length > RSYNC_REPORT_NAMES ? ` (+${shipped.length - RSYNC_REPORT_NAMES} more)` : ''
        console.log(`[build:${job.name}] rsync shipped ${shipped.length} files in ${Date.now() - transferStarted}ms for ${scope}${shipped.length ? `: ${shown}${more}` : ''}`)
        for (const index of indices) message.a[index] = directory
        return message
      }

      const send = payload => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload))
      }

      ;(async () => {
        // Read BEFORE connecting, so a project the server cannot describe fails
        // here with that as the reason rather than as a confused executor.
        const project = await readProject(job.name)
        if (!project) throw new Error(`no project record for ${job.name}`)
        const head = publishedHead ? await publishedHead(job.name) : null

        // Bounded retry over the whole pre-connect gate as one unit: fetch +
        // status + parse + revision check. A deploy-cutover window reads as
        // unreachable, non-200, truncated, or revision-mismatched, and each
        // resolves itself when the new executor boots. Anything still failing
        // after the budget is a dead executor, so the LAST error is thrown
        // unchanged and the `.catch` below keeps its current string.
        //
        // Pre-connect scope only: `localizePaths` below runs mid-build with the
        // worker waiting on an RPC deadline, and retrying there holds a slot.
        const executor = await checkExecutorHealthWithRetry({
          url: `${httpUrl}/health`,
          fetchImpl, expectedRevision,
          budgetMs: healthRetryBudgetMs, baseDelayMs: healthRetryBaseDelayMs, sleepImpl,
        })
        if (!colocated && !executor?.rsync?.port) {
          throw new Error(`remote build for ${job.name} needs the executor rsync endpoint, and the executor reports none`)
        }
        rsyncEndpoint = executor?.rsync || null

        mkdirSync(stagingRoot, { recursive: true })
        sweepStaleStaging()
        if (colocated) {
          // The base only: per-publish directories derive from it in
          // `localizePaths` and are pushed to `staged` there, so teardown
          // sees exactly the directories that exist.
          stagePath = join(stagingRoot, `${COLOCATED_STAGE_PREFIX}${randomUUID()}`)
        }

        socket = connect(socketUrl)
        socket.on('error', error => fail(`remote build executor at ${executorUrl} failed for ${job.name}: ${error.message}`))
        // Before the worker's own exit message, a close means the executor went
        // away mid-build -- in practice a deploy stopping it -- not that the
        // build failed. The queue runs such a build again.
        socket.on('close', () => finish(1, null, `remote build executor closed the connection for ${job.name} before the build finished`, { executorLost: true }))
        socket.on('open', () => send({
          t: 'job',
          version: EXECUTOR_PROTOCOL_VERSION,
          job: {
            name: job.name,
            kind: job.kind,
            sourceRevision: job.sourceRevision,
      // Sent wherever the revision is sent. A field the worker reads and the transport drops
      // is how `liveRoots` and `branch` were each lost on these lines.
      ...(job.buildTree ? { buildTree: job.buildTree } : {}),
            acceptSeq: job.acceptSeq,
            osPriority: job.osPriority,
            project,
            publishedHead: head,
            git,
            ...(stagePath ? { stagePath } : {}),
            documentRoot: job.documentRoot,
            // Authoritative relevance heads for the worker's scope diffs;
            // absent when the dispatcher could not resolve them, which the
            // worker tolerates via its local journal read. Not the same as
            // `publishedHead` above, which is the git head for cache warmth.
            ...(job.scopeHeads ? { scopeHeads: job.scopeHeads } : {}),
            // The live-root snapshot. Named here as well as in the local
            // transport, because an executor on another box reads only what this
            // envelope carries -- which is precisely why the worker cannot fall
            // back to a journal read for it.
            ...(Array.isArray(job.liveRoots) ? { liveRoots: job.liveRoots } : {}),
            branch: job.branch,
            ...(job.sourceSubmittedAt ? { sourceSubmittedAt: job.sourceSubmittedAt } : {}),
            ...(job.queuedAt ? { queuedAt: job.queuedAt } : {}),
            ...(job.startedAt ? { startedAt: job.startedAt } : {}),
          },
        }))
        socket.on('message', async raw => {
          let message
          try { message = JSON.parse(raw.toString('utf8')) } catch { return }
          if (message.t === 'accepted') return
          if (message.t === 'priority-result') {
            const pending = priorityRequests.get(message.id)
            if (!pending) return
            priorityRequests.delete(message.id)
            clearTimeout(pending.timer)
            pending.resolve(message.outcome)
            return
          }
          if (message.t === 'exit') {
            finish(message.code ?? null, message.signal ?? null, message.output || '')
            try { socket.close() } catch { /* already closing */ }
            return
          }
          if (message.t === 'executor-error') {
            fail(`remote build executor for ${job.name}: ${message.error}`)
            return
          }
          try {
            const localized = await localizePaths(message)
            delete localized.instance
            delete localized.staged
            onMessage(localized, { send })
          } catch (error) {
            // The worker is waiting on this RPC and the server cannot answer it
            // honestly, so it is answered as the failure it is rather than left
            // to the worker's own deadline.
            logError(`[build:${job.name}] ${error.message}`)
            if (message.t === 'rpc') send({ t: 'rpc-result', id: message.id, ok: false, error: error.message })
            onError?.(error)
          }
        })
      })().catch(error => fail(`remote build for ${job.name} could not start: ${error.message}`))

      return {
        cancel(reason = null) {
          cancelled = true
          killRsync()
          send({ t: 'cancel', ...(reason ? { reason } : {}) })
          // The executor kills its worker and answers with `exit`. If it is
          // already gone, the socket's own close settles this instead — which is
          // why `finish` is idempotent rather than relying on one of the two.
          if (socket?.readyState !== WebSocket.OPEN) {
            finish(null, 'SIGTERM', `remote build for ${job.name} was cancelled with no executor connection`)
            return
          }
          // Wedged, not gone: the socket is open and the executor answers
          // nothing — no `exit`, no close. Without a bound here the queue
          // holds this build's slot until the server restarts, which is how
          // corpse builds starve admitted jobs while each edit still logs as
          // admitted. Settle locally when the wait outlasts the executor's
          // plausible kill time; an answer that lands first still wins through
          // `finish`'s idempotence.
          if (cancelTimer) clearTimeout(cancelTimer)
          cancelTimer = setTimeout(() => {
            cancelTimer = null
            try { socket?.close?.() } catch { /* already closing */ }
            finish(null, 'SIGTERM', `remote build for ${job.name} left its cancel unanswered for ${Math.round(cancelTimeoutMs / 1000)}s; settling locally and releasing its slot`)
          }, Math.max(1, cancelTimeoutMs))
          cancelTimer.unref?.()
        },
        // The executor owns the process group, so it applies the scheduling
        // class and answers with the observed outcome. A transport acceptance
        // is not enough here: the queue must not record a promotion that the
        // executor failed to perform.
        setPriority(value) {
          if (socket?.readyState !== WebSocket.OPEN) return { ok: false, reason: 'no-executor-connection' }
          const id = nextPriorityRequestId++
          return new Promise(resolve => {
            const timer = setTimeout(() => {
              priorityRequests.delete(id)
              resolve({ ok: false, reason: 'executor-priority-timeout' })
            }, 5_000)
            timer.unref?.()
            priorityRequests.set(id, { resolve, timer })
            send({ t: 'setPriority', id, value })
          })
        },
        get cancelled() { return cancelled },
      }
    },
  }
}

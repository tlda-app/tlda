import { BuildQueueStore } from './build-queue-store.mjs'
import { osPriorityForViewed } from './build-priority.mjs'
import { normalizeIsoTimestamp } from './build-timings.mjs'

/**
 * The build queue: one row per project and revision, drained in order.
 *
 * Skip's build model, 2026-10-03 — *"literally it is supposed to be the same
 * fucking queue"*, *"this is not meant to be document oriented"*, a row is a
 * *"full project build"*. What a build renders is the build's decision.
 *
 * WHAT WAS DELETED AND WHY IT EXISTED. A `document_root` in the row key made
 * rows plural per revision, and the machinery below it existed only to manage
 * that plurality:
 *
 *   - `thinLinearVsTip`, a pairwise `thinPending` with a resumable cursor, a
 *     per-document branch of `killNeedingRebase`, and `cancelSupersededRunning`
 *     — four separate git-ancestry supersession passes, all answering "which of
 *     these rows is still wanted".
 *   - two concurrency lanes and a `nextPending` that ran a presence lookup
 *     **per row**, 1,058 of them per drain on the iMac.
 *   - a high/low executor split, because bulk thinning held new admissions'
 *     acknowledgements for 108–450 seconds while the daemon gave up at 15.
 *   - `requestAggregate`, feeding a revision aggregator that gated the
 *     project's head on *every* document row completing.
 *
 * With one row per revision none of those questions arise. A newer revision
 * supersedes an older one through the single ancestry thin that was always
 * here, and the drain is the store's order.
 *
 * The two bounds below are kept because each was earned by an outage, and
 * neither is about document plurality.
 */

export function failedBuildRpcResult(id, error) {
  return {
    t: 'rpc-result', id, ok: false,
    error: error?.message || String(error),
    errorStack: error?.stack || null,
  }
}

function formatBudget(ms) {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${Math.round(ms / 3_600_000)}h`
}

export function createBuildQueue({
  transport,
  getProjectsDir,
  relayMessage,
  recordAdmission = async () => {},
  // Called BEFORE a row is written, so a submission that must not become
  // runnable never does. The queue stays format-blind: it does not know what is
  // being checked, only that a throw here means do not admit.
  checkBeforeAdmit = async () => {},
  recordDisposition = async () => {},
  getCurrentHead = async () => null,
  isAncestor = async (ancestor, descendant) => ancestor === descendant,
  random = Math.random,
  store = new BuildQueueStore(),
  serializeProject = async (_project, operation) => operation(),
  logError = (name, error) => console.error(`[build-queue] worker error for ${name}: ${error.message}`),
  getIsViewed = null,
  // Called once per source transaction the queue accepts: a revision admitted
  // for the first time whose base is the current head. Not for a duplicate
  // admission, a rebuild of a settled row, or a `needs-rebase` refusal. It runs
  // after the admission is durable and its failure never fails the admission.
  onAccepted = async () => {},
}, options = {}) {
  const configured = Number(options.maxConcurrency)
  const maxConcurrency = Number.isFinite(configured) && configured >= 1 ? configured : 2
  const buildPriority = Number.isFinite(Number(options.priority)) ? Number(options.priority) : 10
  // How long a build may say NOTHING before its slot is taken back. A
  // worker-liveness threshold, not a duration limit: workers heartbeat
  // independently of renderer output, so a long quiet R chunk stays live while
  // a suspended worker loses its slot. One was found suspended in state T for
  // 34 minutes, 0.2% CPU, holding its slot for good. Set 0 to disable.
  const configuredStall = Number(options.stallTimeoutMs)
  const stallTimeoutMs = Number.isFinite(configuredStall) && configuredStall >= 0 ? configuredStall : 90_000
  // The wall-clock bound on one ATTEMPT. The stall watchdog is liveness, and a
  // render hung with its event loop alive never trips it — measured on testing
  // 2026-09-24 as corpse builds holding both slots, one ten days old, while
  // admitted jobs starved. 12h is twenty times the longest legitimate build on
  // record, so it reaps the hung, not the slow. Set 0 to disable.
  const configuredBudget = Number(options.timeBudgetMs)
  const timeBudgetMs = Number.isFinite(configuredBudget) && configuredBudget >= 0 ? configuredBudget : 43_200_000
  const now = Date.now
  const running = new Map()
  // Submissions already run again once after losing their executor, so an
  // executor that keeps dying fails the build instead of looping.
  const requeuedAfterExecutorLoss = new Set()
  let activeCount = 0
  let shuttingDown = false

  // One serialized chain for every store mutation. The two-queue executor this
  // replaces existed because bulk pairwise thinning could hold a new row's
  // acknowledgement behind it; there is no bulk thinning left to hold anything.
  let transitions = Promise.resolve()
  function transition(operation) {
    const current = transitions.then(operation, operation)
    transitions = current.catch(() => {})
    return current
  }

  const jobFromRow = row => ({
    id: row.id,
    acceptSeq: row.id,
    name: row.project,
    kind: row.kind,
    sourceRevision: row.revision,
    daemonId: row.daemon_id,
    branch: row.branch,
    integerPriority: row.integer_priority,
    fractionalPriority: row.fractional_priority,
    priority: row.priority,
    startedOnce: row.started_once === 1,
    queuedAt: normalizeIsoTimestamp(row.created_at),
    startedAt: row.state === 'running' ? normalizeIsoTimestamp(row.updated_at) : null,
  })

  async function settle(row, state, result = null) {
    const terminal = state === 'complete' ? 'complete' : state === 'failed' ? 'failed' : 'killed'
    // `store.settle` writes the row's terminal `updated_at`; everything after it
    // is outside the queue lifetime any later reader can measure.
    const beforeStoreSettleAt = Date.now()
    const saved = store.settle(row.id, terminal, result?.reason || result?.error || null)
    const stampedAt = Date.now()
    if (!saved) return
    // Every row's end, by revision and reason. A build that was superseded or
    // cancelled otherwise leaves no line naming what ended it.
    const why = result?.reason ? ` — ${result.reason}${result.by ? ` by ${result.by}` : ''}` : ''
    console.log(`[build-queue] ${row.project} ${row.revision}: ${terminal}${why}`)
    await recordDisposition(jobFromRow(saved), terminal, result)
    console.log(
      `[build-queue] ${row.project}: settle -- store write ${stampedAt - beforeStoreSettleAt}ms,`
      + ` recordDisposition ${Date.now() - stampedAt}ms after the stamp`,
    )
  }

  // Kill pending rows an admitted descendant supersedes. One pass, per project:
  // a revision that is an ancestor of another pending revision of the same
  // project is not worth building. Divergent revisions — neither descending the
  // other — both survive and converge at the publication's compare-and-swap.
  async function thinPending(project = null) {
    if (shuttingDown) return
    const pending = store.list('pending', project)
    const remove = new Map() // ancestor row id → the revision that supersedes it
    for (const ancestor of pending) {
      for (const descendant of pending) {
        if (ancestor.id === descendant.id || ancestor.project !== descendant.project) continue
        if (remove.has(ancestor.id)) continue
        if (await isAncestor(ancestor.revision, descendant.revision, ancestor.project)) {
          remove.set(ancestor.id, descendant.revision)
          break
        }
      }
      if (shuttingDown) return
    }
    for (const row of pending) {
      if (shuttingDown) return
      if (!remove.has(row.id)) continue
      await settle(row, 'killed', { reason: 'superseded', by: remove.get(row.id), byPendingDescendant: true, thinned: true })
    }
  }

  async function killNeedingRebase(project, head) {
    const live = store.list().filter(candidate => (
      candidate.project === project && ['pending', 'running'].includes(candidate.state)
    ))
    for (const row of live) {
      if (!head) continue
      const current = await isAncestor(head, row.revision, project)
      if (shuttingDown) return
      if (current) continue
      if (row.state === 'pending') await settle(row, 'killed', { reason: 'needs-rebase', pending: true })
      else running.get(row.id)?.cancel('needs-rebase')
    }
  }

  /**
   * The next row to start: one whose project is being looked at, if any.
   *
   * Skip's design, 8876987: *"separate compilation that prioritizes compiling
   * things that are being looked at and backgrounds everything"*, and tonight,
   * *"if it's what i'm looking at, it builds before shit i'm not"*.
   *
   * ONE LOOKUP PER DISTINCT PROJECT, which is what one row per revision buys.
   * The version this replaces asked once per durable row — 1,058 presence
   * lookups per drain on the iMac — because every document of every revision
   * was still a candidate. The ordering was never the problem; the cardinality
   * was.
   *
   * A presence outage orders by the store instead of wedging: unknown is not
   * viewed, and never a reason to skip a row.
   */
  async function nextPending(pending) {
    if (typeof getIsViewed !== 'function' || pending.length < 2) return pending[0] || null
    const verdicts = new Map()
    for (const row of pending) {
      if (!verdicts.has(row.project)) {
        try {
          verdicts.set(row.project, (await getIsViewed(row.project)) === true)
        } catch (error) {
          logError(row.project, new Error(`viewed lookup failed, ordering without it: ${error?.message || error}`))
          verdicts.set(row.project, false)
        }
      }
      if (verdicts.get(row.project)) return row
    }
    return pending[0] || null
  }

  async function drain() {
    while (!shuttingDown && activeCount < maxConcurrency) {
      const pending = store.list('pending')
      const candidate = await nextPending(pending)
      if (shuttingDown) break
      if (!candidate) break
      // Re-validated at START, not just at admission. The head may have moved
      // while this row waited — or across a restart, which re-queues running
      // rows as pending — and starting a build the publication must refuse
      // burns a full render to learn what git already knows.
      const head = await getCurrentHead(candidate.project)
      if (shuttingDown) break
      const current = !head || await isAncestor(head, candidate.revision, candidate.project)
      if (shuttingDown) break
      if (!current) {
        await settle(candidate, 'killed', { reason: 'needs-rebase', stage: 'before-start', head })
        continue
      }
      const row = store.start(candidate.id)
      if (!row) continue
      await start(row)
    }
  }

  async function start(row) {
    const job = jobFromRow(row)
    let workerFailure = null
    let cancelled = false
    let budgetExceeded = false
    let budgetTimer = null
    let relays = Promise.resolve()
    let acceptingMessages = true
    let lastHeard = now()
    activeCount += 1

    const stallTimer = stallTimeoutMs > 0 ? setInterval(() => {
      if (cancelled || !running.has(row.id)) return
      const silentFor = now() - lastHeard
      if (silentFor < stallTimeoutMs) return
      const stalled = new Error(
        `build produced no output for ${Math.round(silentFor / 1000)}s; treating the build as stalled and releasing its slot`,
      )
      logError(job.name, stalled)
      // `workerFailure`, NOT `cancelled`. onExit reads cancelled as 'killed',
      // which is the word for something somebody asked to stop; nobody asked
      // for this. A stall is a build that failed, and it settles as failed.
      workerFailure = stalled
      running.get(row.id)?.handle?.cancel?.()
    }, Math.max(100, Math.floor(stallTimeoutMs / 4))) : null
    stallTimer?.unref?.()

    if (timeBudgetMs > 0) {
      budgetTimer = setTimeout(() => {
        if (cancelled || !running.has(row.id)) return
        budgetExceeded = true
        const overrun = new Error(
          `build exceeded its time budget of ${formatBudget(timeBudgetMs)} without finishing; treating the build as failed and releasing its slot`,
        )
        logError(job.name, overrun)
        workerFailure = overrun
        running.get(row.id)?.handle?.cancel?.()
      }, timeBudgetMs)
      budgetTimer?.unref?.()
    }

    function relay(message, channel) {
      // A transport can finish while an async delivery (for example staging a
      // diagnostic RPC) is still pending. Its callback belongs to this exact
      // submission, never a later retry of the same revision.
      if (!acceptingMessages || !running.has(row.id) || store.get(job.name, job.sourceRevision)?.id !== row.id) {
        if (message?.t === 'rpc') channel?.send?.(failedBuildRpcResult(message.id,
          new Error(`build submission ${row.id} for ${job.name} is no longer accepting messages`)))
        return
      }
      // ANY message is proof the worker's event loop is running. In particular,
      // heartbeats do not depend on a renderer producing stdout.
      lastHeard = now()
      if (message?.t === 'heartbeat') return
      if (message?.t === 'done' && message.ok === false) {
        workerFailure = new Error(message.error || `build worker for ${job.name} failed`)
        workerFailure.remoteStack = message.errorStack || null
        workerFailure.diagnostics = message.diagnostics ?? null
      }
      relays = relays.then(async () => {
        if (message?.t === 'rpc') {
          try {
            const result = await relayMessage?.(job.name, message, job)
            channel?.send?.({ t: 'rpc-result', id: message.id, ok: true, result })
          } catch (error) {
            channel?.send?.(failedBuildRpcResult(message.id, error))
          }
          return
        }
        await relayMessage?.(job.name, message, job)
      }).catch(error => logError(job.name, error))
    }

    async function onExit(code, signal, output, exit = {}) {
      if (!acceptingMessages) return
      // Close admission BEFORE capturing the relay chain. Previously a late
      // RPC could append to a different promise after this await started and
      // mutate the project after settlement and re-admission.
      acceptingMessages = false
      if (stallTimer) clearInterval(stallTimer)
      if (budgetTimer) clearTimeout(budgetTimer)
      await relays
      if (!running.delete(row.id)) return
      activeCount = Math.max(0, activeCount - 1)
      // The server is stopping, not the build failing. Its row stays running
      // in the store, which is what recovery at the next start re-runs; a
      // killed row would never build again.
      if (cancelled && job.cancelReason === 'server-shutdown') {
        console.log(`[build-queue] ${job.name}: the server is stopping before ${job.sourceRevision} finished; it builds again at the next start`)
        return
      }
      // A build whose executor went away (a deploy stops the executor and the
      // server together, and the server used to record the build failed in the
      // second before it stopped) did not fail. Put it back as recovery at
      // startup would; a server that is also stopping finds it pending at boot.
      if (exit.executorLost && !workerFailure && !cancelled && !requeuedAfterExecutorLoss.has(row.id)) {
        requeuedAfterExecutorLoss.add(row.id)
        const requeued = await transition(async () => {
          const pending = store.requeue(row.id)
          if (pending) await drain()
          return pending
        })
        if (requeued) {
          console.log(`[build-queue] ${job.name}: the build executor closed the connection before ${job.sourceRevision} finished; queued to build again`)
          return
        }
      }
      if (!workerFailure && !cancelled && (code || signal)) {
        // A worker that died WITHOUT reporting leaves this as the only account,
        // and on its own it says nothing: "exited with code 1" is what the
        // observer saw, not what happened. Its last output is the explanation,
        // and it otherwise goes only to a process log that rotates in minutes.
        // The signal matters as much as the code: a thrown error and the kernel
        // reclaiming memory are indistinguishable without it.
        const how = signal ? `killed by ${signal}` : `exited with code ${code}`
        const lastWords = output?.trim()
        workerFailure = new Error(lastWords
          ? `build worker for ${job.name} ${how}. Its last output:\n${lastWords}`
          : `build worker for ${job.name} ${how}, and produced no output to explain it`)
      }
      await transition(async () => {
        await settle(
          row,
          cancelled ? 'killed' : workerFailure ? 'failed' : 'complete',
          cancelled
            ? { reason: job.cancelReason || 'cancelled', exitCode: code }
            : workerFailure
            ? {
                error: workerFailure.message,
                errorStack: workerFailure.remoteStack || workerFailure.stack,
                exitCode: code,
                ...(budgetExceeded ? { reason: 'build-time-budget' } : {}),
                diagnostics: workerFailure.diagnostics ?? null,
              }
            : { exitCode: code },
        )
        await drain()
      })
    }

    // The row is in `running` BEFORE the transport is awaited: the worker can
    // exit (fork failure, crash at boot) while start() is suspended, and onExit
    // settles only rows it finds here. A cancel landing in that window marks the
    // job and is applied to the real handle as soon as start() resolves.
    let handle = null
    const entry = {
      ...job,
      viewed: false,
      osPriority: buildPriority,
      handle: null,
      cancel(reason = 'cancelled') {
        cancelled = true
        job.cancelReason = reason
        handle?.cancel(reason)
      },
    }
    running.set(row.id, entry)
    try {
      // Seed the initial scheduling class from current presence: a build for
      // a project under view starts foreground; everything else keeps
      // today's background start. Inside the existing start-failure boundary:
      // a failed lookup fails the start through the catch below — terminal
      // and visible, never a silent background start. Reprioritization still
      // owns the steady state and is a no-op when it agrees with this.
      if (typeof getIsViewed === 'function' && (await getIsViewed(job.name)) === true) {
        entry.viewed = true
        entry.osPriority = osPriorityForViewed(true)
      }
      handle = await transport.start({
        ...job,
        projectsDir: getProjectsDir(),
        osPriority: entry.osPriority,
      }, { onMessage: relay, onError: error => logError(job.name, error), onExit })
    } catch (error) {
      // `transport.start` rejected, so nothing will call `onExit` on its own and the failure
      // would otherwise go unreported — no disposition written, no account of why.
      //
      // The REAL error becomes `workerFailure`, as the stall and overrun paths above do, so
      // `onExit` reports it with its own message and stack. Passing it as `output` instead
      // makes `onExit` render a worker exit and a last-output account for a worker that may
      // never have started.
      //
      // NOT AWAITED: `onExit` awaits `relays` and then drains, and awaiting it from inside
      // this transition deadlocks. Its own failure goes to `logError`, because an error
      // raised while reporting an error has nowhere further to go.
      workerFailure = error instanceof Error ? error : new Error(String(error))
      queueMicrotask(() => {
        onExit(1, null, undefined).catch(reportError => logError(job.name, reportError))
      })
      return
    }
    entry.handle = handle
    if (cancelled) handle.cancel(job.cancelReason || 'cancelled')
  }

  function admitBuild(project, { revision, daemonId, branch = 'main', kind = 'build', liveRoots = null }, { retryTerminal = false } = {}) {
    if (!project || !revision || !daemonId || !branch) return Promise.reject(new Error('project, revision, daemonId, and branch are required'))
    // The Git HTTP receive path and the daemon's explicit admission message can
    // name the same proposal. Once that exact row exists, admission is already
    // durable; making the duplicate wait behind the project's publication lock
    // can withhold its acknowledgement for the whole build and make the daemon
    // time out after the revision has been accepted successfully.
    const existing = store.get(project, revision)
    const retryingTerminal = existing && retryTerminal && ['complete', 'failed', 'killed'].includes(existing.state)
    if (existing && !retryingTerminal) {
      // The duplicate's side effects used to be fire-and-forget, so that a
      // duplicate admission's acknowledgement never waited on the publication
      // chain. That is still true of the drain -- but NOT of the admission
      // record, because a live-root snapshot that conflicts throws from there,
      // and a thrown conflict resolved as a successful duplicate admission is
      // the silent-success this exists to remove. So the record is awaited and
      // its failure is the caller's; only the drain stays detached.
      //
      // A SETTLED ROW RECORDS NOTHING. Admission means an attempt is about to
      // run -- `recordRevisionAdmission` acts on exactly that assumption, and a
      // submission id above the journal's clears the previous attempt's
      // disposition and its `version` record to make room for the new one. No
      // attempt follows a terminal row: the drain below is already gated on
      // that, so recording one leaves the revision claiming `pending` with
      // nothing that will ever settle it. Counted from the 2026-11-03 journal
      // scan: 359 revision lifecycles across 73 projects were reset this way
      // between 09:41:09 and 09:48:03 UTC on 31 October 2026, within hours of
      // the branch being served. Eleven were the latest revision of their
      // project, which then reported `building` with no worker and no
      // supported way back -- `rerunFailedRevision` refuses a complete row by
      // design, and `rebuildMissingArtifacts` needs a measured cache miss.
      //
      // The conflict still has to surface, so the check that guards a fresh
      // admission runs here instead. It compares the held live-root snapshot
      // against the incoming declaration and throws on a conflict exactly as
      // the record did, without writing an attempt that is not being made.
      const settled = ['complete', 'failed', 'killed'].includes(existing.state)
      return transition(async () => {
        if (settled) await checkBeforeAdmit(project, { revision, liveRoots })
        else {
          await recordAdmission(jobFromRow(existing), { liveRoots })
          void transition(() => drain()).catch(error => logError(project, error))
        }
        return existing
      })
    }
    let accepted = null
    return serializeProject(project, () => transition(async () => {
      // First, before `store.admit` and before any terminal row is removed for
      // a retry. A throw here leaves the queue exactly as it was: no pending
      // row to be found by a later drain or by `recover()` at startup, and no
      // valid terminal row destroyed on the way to refusing.
      await checkBeforeAdmit(project, { revision, liveRoots })
      let admittedRow = store.get(project, revision)
      const firstAdmission = !admittedRow
      if (admittedRow && retryTerminal && ['complete', 'failed', 'killed'].includes(admittedRow.state)) {
        store.removeTerminalRevision(project, revision)
        admittedRow = null
      }
      if (!admittedRow) {
        const fractionalPriority = random()
        if (!(fractionalPriority >= 0 && fractionalPriority < 1)) throw new Error('build queue random source must return a value in [0, 1)')
        const head = await getCurrentHead(project)
        const valid = !head || await isAncestor(head, revision, project)
        admittedRow = store.admit({
          project, revision, daemonId, branch, kind, fractionalPriority,
          state: valid ? 'pending' : 'killed',
          reason: valid ? null : 'needs-rebase',
        }).row
        if (valid && firstAdmission) accepted = { project, revision, previous: head || null }
      }
      // BEFORE the thin and the drain below, which is the whole point of its
      // position: `drain()` can start a worker, and a worker that starts before
      // the revision's live-root snapshot is recorded would refuse a revision
      // whose declaration arrives microseconds later. Inside the serialized
      // transition, the snapshot is there before anything can read it.
      await recordAdmission(jobFromRow(admittedRow), { liveRoots })
      if (!['complete', 'failed', 'killed'].includes(admittedRow.state)) {
        await thinPending(project)
        await drain()
      }
      return admittedRow
    })).then(row => {
      if (accepted) {
        const event = accepted
        void Promise.resolve().then(() => onAccepted(event)).catch(error => logError(project, error))
      }
      return row
    })
  }

  async function publishedHeadChanged(project, head) {
    return transition(async () => {
      await killNeedingRebase(project, head)
      await drain()
    })
  }

  async function recover() {
    return transition(() => drain())
  }

  /**
   * Stop ONE revision's build. Narrower than `killBuild`, which settles every
   * pending row of a project and cancels everything running for it — too broad
   * when the reason concerns a single revision, because it would discard
   * unrelated queued work as collateral.
   */
  async function killRevision(project, revision, reason = 'cancelled') {
    return transition(async () => {
      const row = store.get(project, revision)
      if (!row) return false
      if (row.state === 'pending') {
        await settle(row, 'killed', { reason })
        return true
      }
      const live = running.get(row.id)
      if (live) {
        live.cancel(reason)
        return true
      }
      return false
    })
  }

  async function killBuild(project) {
    return transition(async () => {
      const affected = []
      for (const row of store.list('pending', project)) {
        await settle(row, 'killed', { reason: 'cancelled', pending: true })
        affected.push({ row, action: 'cancelled' })
      }
      for (const job of running.values()) {
        if (job.name !== project) continue
        const row = store.get(project, job.sourceRevision)
        job.cancel()
        affected.push({ row, action: 'cancel_requested' })
      }
      // A running worker settles on exit, outside this transition. Report the
      // row as it stands; sending cancel is not proof that the process exited.
      return affected.map(({ row, action }) => {
        const current = store.get(project, row.revision)
        return { id: current.id, revision: current.revision, state: current.state, reason: current.terminal_reason, action }
      })
    })
  }

  async function killAllDispatchedBuilds() {
    shuttingDown = true
    for (const job of running.values()) job.cancel('server-shutdown')
  }

  async function removeProject(project) {
    return transition(async () => {
      for (const job of running.values()) if (job.name === project) job.cancel('project-deleted')
      const removed = store.removeProject(project)
      await drain()
      return removed
    })
  }

  /**
   * Re-assert every running build's scheduling class against current viewing.
   *
   * The promotion path, and the other half of *"prioritizes compiling things
   * that are being looked at and backgrounds everything"*: a background build
   * that becomes viewed changes class in place — same process, same slot, no
   * cancel and no restart. Bounded by the number of running builds, not by the
   * queue's depth. A failed change leaves the build running in its current
   * class and is never substituted with a restart.
   */
  async function reprioritizeRunning() {
    if (typeof getIsViewed !== 'function') return []
    const changes = []
    for (const [id, job] of running) {
      let isViewed
      try {
        isViewed = (await getIsViewed(job.name)) === true
      } catch (error) {
        logError(job.name, new Error(`viewed lookup failed, keeping build priority: ${error?.message || error}`))
        continue
      }
      const osPriority = osPriorityForViewed(isViewed)
      if (job.viewed === isViewed && job.osPriority === osPriority) continue
      job.viewed = isViewed
      const previous = job.osPriority
      let outcome
      try {
        outcome = await job.handle?.setPriority?.(osPriority) ?? { ok: false, reason: 'transport-cannot-change-scheduling-class' }
      } catch (error) {
        outcome = { ok: false, reason: error?.message || String(error) }
      }
      if (outcome?.ok !== false) job.osPriority = osPriority
      changes.push({ id, name: job.name, sourceRevision: job.sourceRevision, viewed: isViewed, previous, osPriority, outcome })
    }
    if (changes.length > 0) await transition(drain)
    return changes
  }

  // Each running build's current scheduling verdict, for the viewing
  // diagnostic: which builds are background right now, and since when unasked.
  const runningPriorities = () => [...running].map(([id, job]) => ({
    id, name: job.name, sourceRevision: job.sourceRevision, viewed: job.viewed, osPriority: job.osPriority,
  }))
  const isBuilding = project => store.list().some(row => row.project === project && ['pending', 'running'].includes(row.state))
  const isBuildKindPending = (project, kind = 'build') => store.list().some(row => (
    row.project === project && row.kind === kind && ['pending', 'running'].includes(row.state)
  ))
  const inspect = () => ({
    pending: store.list('pending').map(jobFromRow),
    running: store.list('running').map(jobFromRow),
    ring: store.ring(),
    all: store.list().map(jobFromRow),
  })

  return {
    admitBuild,
    reprioritizeRunning,
    runningPriorities,
    publishedHeadChanged,
    recover,
    killBuild,
    killRevision,
    killAllDispatchedBuilds,
    removeProject,
    isBuilding,
    isBuildKindPending,
    inspect,
    // Publication can outlive worker exit. Keep it visible while accepted
    // relays drain, including when cancellation has already been requested.
    workState: () => ({ active: running.size, pending: store.list('pending').length }),
    store,
    // Every admission records its revision inside this chain, so an operation
    // run here sees no accepted head advance until it finishes.
    serializeAdmissions: operation => transition(operation),
  }
}

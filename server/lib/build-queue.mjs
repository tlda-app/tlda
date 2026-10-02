import { BuildQueueStore } from './build-queue-store.mjs'
import { osPriorityForViewed } from './build-priority.mjs'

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
  recordDisposition = async () => {},
  runAggregate = async () => {},
  getCurrentHead = async () => null,
  isAncestor = async (ancestor, descendant) => ancestor === descendant,
  random = Math.random,
  store = new BuildQueueStore(),
  serializeProject = async (_project, operation) => operation(),
  logError = (name, error) => console.error(`[build-queue] worker error for ${name}: ${error.message}`),
  getIsViewed = null,
}, options = {}) {
  const configured = Number(options.maxConcurrency)
  const maxConcurrency = Number.isFinite(configured) && configured >= 1 ? configured : 2
  const maxViewedConcurrency = Math.max(1, Number(options.maxViewedConcurrency) || 1)
  const maxBackgroundConcurrency = Math.max(1, Number(options.maxBackgroundConcurrency) || 1)
  const buildPriority = Number.isFinite(Number(options.priority)) ? Number(options.priority) : 10
  // How long a build may say NOTHING before its slot is taken back.
  //
  // This is a worker-liveness threshold, not a duration limit. A build worker
  // sends heartbeats independently of renderer output, so a long, quiet R
  // chunk remains live while a suspended worker still loses its slot.
  //
  // 90s is six missed seconds-apart flushes. Set to 0 to disable, which is what
  // a test does when it drives the clock itself.
  const configuredStall = Number(options.stallTimeoutMs)
  const stallTimeoutMs = Number.isFinite(configuredStall) && configuredStall >= 0 ? configuredStall : 90_000
  // How long one build ATTEMPT may run before it is failed and its slot taken
  // back. The stall watchdog above is liveness, not progress: heartbeats prove
  // the worker's event loop, and a render hung with its loop alive never trips
  // it — measured on testing 2026-09-24 as corpse builds holding both worker
  // slots, one 10 days old, while admitted jobs starved. The budget bounds the
  // attempt: 12h default is twenty times the longest legitimate build on
  // record (0.6h), so it reaps the hung, not the slow. Set to 0 to disable.
  const configuredBudget = Number(options.timeBudgetMs)
  const timeBudgetMs = Number.isFinite(configuredBudget) && configuredBudget >= 0 ? configuredBudget : 43_200_000
  // Deliberately NOT an injectable clock. An injected `now` looks testable and
  // is not: the watchdog below is a real `setInterval`, so a test that advances
  // a fake clock proves the arithmetic and never runs the timer that has to
  // fire. The test sets a small threshold and waits instead, which exercises
  // the path that actually ships.
  const now = Date.now
  const running = new Map()
  let activeCount = 0
  let shuttingDown = false
  // One serialized executor, two queues. High carries every admission, drain,
  // disposition and kill in FIFO order; low carries only bounded thin chunks.
  // After each operation the executor runs the oldest high op if any, else the
  // oldest low op — so a new admission's ack never waits behind bulk thinning
  // while all store mutation stays serialized under this one authority. Strict
  // priority: under a continuous stream of high ops, low chunks wait for a
  // quiet moment; the per-admit linear tip check keeps the common case thin.
  const highQueue = []
  const lowQueue = []
  let executorRunning = false
  function pumpExecutor() {
    if (executorRunning) return
    const next = highQueue.length ? highQueue.shift() : lowQueue.shift()
    if (!next) return
    executorRunning = true
    Promise.resolve()
      .then(next.operation)
      .then(
        // The next op starts BEFORE the completed op's awaiters continue:
        // that is the promise chain's attach order this replaces, and the
        // queue's tests pin its observable effect (a disposition recorded
        // by a follow-up op is visible immediately after the await).
        value => { executorRunning = false; pumpExecutor(); next.resolve(value) },
        error => { executorRunning = false; pumpExecutor(); next.reject(error) },
      )
  }
  function enqueueExecutor(queue, operation) {
    return new Promise((resolve, reject) => {
      queue.push({ operation, resolve, reject })
      pumpExecutor()
    })
  }
  function transition(operation) { return enqueueExecutor(highQueue, operation) }
  function transitionLow(operation) { return enqueueExecutor(lowQueue, operation) }

  // Background full thins, coalesced per project: ONE chunk chain in flight
  // per project no matter how many proposal refs re-admit it. The flag clears
  // when the op STARTS, so work requested mid-op re-queues once and converges
  // instead of piling O(pendings²) thins behind every admission.
  const postAdmitEnqueued = new Set()
  // Ancestry pairs per background thin chunk. thinPending is O(pendings²) git
  // subprocesses; each chunk is bounded so a low op never hogs the executor.
  // 25 pairs ≈ 2s worst link; unfinished work re-queues until no pairs remain.
  const THIN_PAIR_BUDGET = 25

  function requestPostAdmit(project) {
    if (shuttingDown || postAdmitEnqueued.has(project)) return false
    postAdmitEnqueued.add(project)
    void transitionLow(async () => {
      postAdmitEnqueued.delete(project)
      if (shuttingDown) return
      // Drain first: a duplicate admission must still nudge its pending row
      // into a free worker slot (tested contract); coalescing means one
      // drain per burst, not one per ref.
      await drain()
      const { done } = await thinPending(project, { pairBudget: THIN_PAIR_BUDGET })
      if (!done) requestPostAdmit(project)
    }).catch(error => logError(project, error))
    return true
  }

  // Revision aggregates, coalesced per project like post-admit thins. Safe
  // to call from inside a transition op (settle does): it only enqueues,
  // and the sweep runs after the current operation completes. Awaiting a
  // transition from inside one would deadlock the executor — the queued op
  // cannot start until the awaiting op finishes — so the sweep itself must
  // likewise enqueue, never await, any follow-up transition it needs.
  const aggregateEnqueued = new Set()
  function requestAggregate(project) {
    if (!project || aggregateEnqueued.has(project)) return false
    aggregateEnqueued.add(project)
    void transitionLow(async () => {
      aggregateEnqueued.delete(project)
      await runAggregate(project)
    }).catch(error => logError(project, error))
    return true
  }

  // Kill pendings this project's newest arrival supersedes: O(pendings) git
  // checks instead of thinPending's O(pendings²). Runs before the foreground
  // drain so rapid saves start only their tip; divergent rows survive for the
  // full thin, which converges them. Same settle shape as thinPending.
  // Supersession is per document: descendants supersede ancestors of the
  // same chapter, and different chapters proceed independently.
  async function thinLinearVsTip(project) {
    const pending = store.list('pending', project)
    if (pending.length < 2) return
    const byDocument = new Map()
    for (const row of pending) {
      const key = row.document_root || ''
      if (!byDocument.has(key)) byDocument.set(key, [])
      byDocument.get(key).push(row)
    }
    for (const rows of byDocument.values()) {
      if (rows.length < 2) continue
      const tip = rows.reduce((a, b) => (b.id > a.id ? b : a))
      for (const row of rows) {
        if (row.id === tip.id) continue
        const superseded = await isAncestor(row.revision, tip.revision, project)
        if (shuttingDown) return
        if (superseded) {
          await settle(row, 'killed', { reason: 'superseded', byPendingDescendant: true, thinned: true })
        }
      }
    }
  }

  const jobFromRow = row => ({
    id: row.id,
    acceptSeq: row.id,
    name: row.project,
    kind: row.kind,
    sourceRevision: row.revision,
    documentRoot: row.document_root || '',
    daemonId: row.daemon_id,
    branch: row.branch,
    integerPriority: row.integer_priority,
    fractionalPriority: row.fractional_priority,
    priority: row.priority,
    startedOnce: row.started_once === 1,
  })

  async function settle(row, state, result = null) {
    const terminal = state === 'complete' ? 'complete' : state === 'failed' ? 'failed' : 'killed'
    const saved = store.settle(row.id, terminal, result?.reason || result?.error || null)
    if (!saved) return
    await recordDisposition(jobFromRow(saved), terminal, result)
  }

  // Resumable thin cursors, one per project: pair index into the pending-id
  // signature the chunk was listed from. Restarting every chunk at pair 0
  // requeues forever when the first budget of pairs holds no ancestor, so a
  // chunk resumes where the last one stopped; any membership change resets
  // the cursor, and a full pass deletes it.
  const thinCursors = new Map()
  async function thinPending(project = null, { pairBudget = Infinity } = {}) {
    if (shuttingDown) return { done: true }
    const pending = store.list('pending', project)
    const pairs = []
    for (const ancestor of pending) {
      for (const descendant of pending) {
        if (ancestor.id === descendant.id || ancestor.project !== descendant.project) continue
        if ((ancestor.document_root || '') !== (descendant.document_root || '')) continue
        pairs.push([ancestor, descendant])
      }
    }
    const key = project ?? '\0all'
    const signature = pending.map(row => row.id).join(',')
    let cursor = thinCursors.get(key)
    if (!cursor || cursor.signature !== signature) {
      cursor = { signature, next: 0 }
      thinCursors.set(key, cursor)
    }
    const remove = new Set()
    const end = Math.min(pairs.length, cursor.next + pairBudget)
    for (let index = cursor.next; index < end; index += 1) {
      const [ancestor, descendant] = pairs[index]
      if (!remove.has(ancestor.id)
        && await isAncestor(ancestor.revision, descendant.revision, ancestor.project)) {
        remove.add(ancestor.id)
      }
    }
    cursor.next = end
    for (const row of pending) {
      if (shuttingDown) return { done: true }
      if (!remove.has(row.id)) continue
      await settle(row, 'killed', { reason: 'superseded', byPendingDescendant: true, thinned: true })
    }
    const done = cursor.next >= pairs.length
    if (done) thinCursors.delete(key)
    return { done }
  }

  async function killNeedingRebase(project, head) {
    const live = store.list().filter(candidate => (
      candidate.project === project && ['pending', 'running'].includes(candidate.state)
    ))
    // Memoized: the kill path already pays one ancestry call per row for the
    // head check below, and the supersession check is pairwise within one
    // document's live rows — small groups, but the same pair recurs.
    const ancestorMemo = new Map()
    const isAncestorMemo = async (ancestor, descendant) => {
      const key = `${ancestor} ${descendant}`
      if (!ancestorMemo.has(key)) ancestorMemo.set(key, await isAncestor(ancestor, descendant, project))
      return ancestorMemo.get(key)
    }
    const byDocument = new Map()
    for (const row of live) {
      const key = row.document_root || ''
      if (!byDocument.has(key)) byDocument.set(key, [])
      byDocument.get(key).push(row)
    }
    for (const row of live) {
      const current = head && await isAncestorMemo(head, row.revision)
      if (shuttingDown) return
      if (current) continue
      if (!head) continue
      // Whole-project rows die stale exactly as before. A document row dies
      // only when a live row of its own document carries a STRICT descendant
      // of its revision — descendants supersede, and that is the whole
      // policy. Same-revision rows never kill each other, and divergent rows
      // (neither descends the other) both survive to converge at the swap,
      // where the per-document CAS refuses the loser. Killing by newest row
      // id here would drop a divergent change no descendant carries. All
      // legacy rows are whole-project, so their timing is unchanged.
      const document = row.document_root || ''
      if (document !== '') {
        let superseded = false
        for (const other of byDocument.get(document)) {
          if (other.id === row.id || other.revision === row.revision) continue
          if (await isAncestorMemo(row.revision, other.revision)) { superseded = true; break }
        }
        if (!superseded) continue
      }
      if (row.state === 'pending') await settle(row, 'killed', { reason: 'needs-rebase', pending: true })
      else running.get(row.id)?.cancel('needs-rebase')
    }
  }

  // Cancel RUNNING rows of one document that an admitted descendant replaces.
  // The thin owns pending rows; a running ancestor otherwise renders to
  // completion and converges only at the swap, so a format whose policy is
  // descendant supersession cancels it here, through the same per-row cancel
  // `killNeedingRebase` uses. The policy lives with the caller — this queue
  // stays format-blind — so TeX keeps build-then-rebase by never calling it.
  // Same-revision rows are not ancestors of each other and are never
  // cancelled here; the exit path settles the cancel as killed/superseded.
  async function cancelSupersededRunning(project, document = '', revision) {
    if (!revision) return
    for (const [id, job] of running) {
      if (job.name !== project || (job.documentRoot || '') !== (document || '')) continue
      if (!job.sourceRevision || job.sourceRevision === revision) continue
      if (await isAncestor(job.sourceRevision, revision, project)) job.cancel('superseded')
    }
  }

  // Whether a document job is viewed right now: a live viewing context
  // naming its project and document. Resolved per drain iteration, failing
  // open — to unordered-by-viewed — so a presence outage restores today's
  // priority order rather than wedging the queue. `null` means unknown (no
  // provider, or the lookup failed), never background.
  async function isViewedForStart(project, document = '') {
    if (typeof getIsViewed !== 'function') return null
    try {
      return (await getIsViewed(project, document || '')) === true
    } catch (error) {
      logError(project, new Error(`viewed lookup failed, ordering without it: ${error?.message || error}`))
      return null
    }
  }

  // Pick from two bounded lanes: one viewed build and one background build.
  // Viewed work wins admission: a viewed job may take any free worker, so a
  // viewed revision never waits on a full viewed lane while a background slot
  // serves lower-priority work (measured 2026-10-01: qtm285-book row 31757
  // pending on the viewed slot its promoted predecessor 31755 held, while the
  // background lane churned failing rvs rows). Background work still takes
  // only the background lane, so an idle foreground lane never causes a
  // second background render to consume its memory. Within each lane, the
  // durable store order remains unchanged.
  async function nextPending(pending) {
    if (typeof getIsViewed !== 'function') return pending[0] ? { row: pending[0], isViewed: false } : null
    const classified = []
    for (const row of pending) classified.push({ row, isViewed: (await isViewedForStart(row.project, row.document_root)) === true })
    classified.sort((a, b) => Number(b.isViewed) - Number(a.isViewed))
    const viewedRunning = [...running.values()].filter(job => job.viewed).length
    const backgroundRunning = running.size - viewedRunning
    // The overflow disjunct is eligibility, not preemption: nothing running is
    // touched, and the job still starts in its own viewed class. Same-project
    // concurrency is safe — each job renders in its own mkdtemp instance and
    // publication serializes per project with head-ancestry refusal — so a
    // viewed revision racing its promoted predecessor converges at the swap.
    return classified.find(candidate => candidate.isViewed
      ? viewedRunning < maxViewedConcurrency || backgroundRunning < maxBackgroundConcurrency
      : backgroundRunning < maxBackgroundConcurrency) || null
  }

  async function drain() {
    while (!shuttingDown && activeCount < maxConcurrency) {
      const pending = store.list('pending')
      if (!pending.length) break
      const selected = await nextPending(pending)
      if (shuttingDown || !selected) break
      const { row: candidate, isViewed } = selected
      // Re-validated at START, not just at admission. The head may have moved
      // while this job waited — or across a restart, which re-queues running
      // rows as pending — and starting a build the publication must refuse burns
      // a full render to learn what git already knows. Refused here it never
      // starts; the publication-time check remains the backstop for a head that
      // moves mid-render.
      const head = await getCurrentHead(candidate.project)
      if (shuttingDown) break
      const current = !head || await isAncestor(head, candidate.revision, candidate.project)
      if (shuttingDown) break
      if (!current) {
        await settle(candidate, 'killed', { reason: 'needs-rebase', stage: 'before-start', head })
        continue
      }
      if (shuttingDown) break
      const row = store.start(candidate.id)
      if (!row) continue
      await start(row, { isViewed })
    }
  }

  async function start(row, { isViewed = false } = {}) {
    const job = jobFromRow(row)
    // One legacy behavior is preserved exactly: without a viewed provider the
    // queue cannot classify, so every build carries the configured priority —
    // today's value, today's level. With a provider the ladder decides per job.
    const osPriority = typeof getIsViewed === 'function' ? osPriorityForViewed(isViewed) : buildPriority
    let workerFailure = null
    let cancelled = false
    let budgetExceeded = false
    let budgetTimer = null
    let relays = Promise.resolve()
    let lastHeard = now()
    activeCount += 1

    // A slot used to come back ONLY when the worker process exited, and nothing
    // anywhere put a bound on that. A worker that stopped -- one was found
    // suspended in state T for 34 minutes, 0.2% CPU, on an idle box -- kept its
    // slot for good, so the queue ran at reduced capacity until the server was
    // restarted, and with every slot held it stopped building anything at all
    // while each edit still logged as admitted.
    //
    // An in-process timeout could never have caught it. The worker's own timers
    // are frozen along with the rest of it, which is why the per-command
    // `timeout: 120000` in build-runner never fired. The bound has to be held by
    // the parent, and this is the parent.
    //
    // Not a death, and deliberately not called one: the submission is settled as
    // FAILED, which is what it is -- a build that did not work. The revision is
    // proposed again afterwards, which is safe because sync re-derives rather
    // than depending on any single attempt having succeeded.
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

    // The wall-clock bound on one ATTEMPT. The stall watchdog above is
    // liveness: heartbeats prove the worker's event loop, so a render hung
    // with its loop alive never trips it. The budget does not care what the
    // worker is doing -- outlast it and the attempt settles as failed with
    // reason `build-time-budget`, the worker is cancelled first, and the slot
    // releases so the queue drains on. Same shape as the stall kill:
    // `workerFailure`, not `cancelled`, because nobody asked for this.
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
      // ANY message is proof the worker's event loop is running. In particular,
      // heartbeats do not depend on a renderer producing stdout.
      lastHeard = now()
      if (message?.t === 'heartbeat') return
      if (message?.t === 'done' && message.ok === false) {
        workerFailure = new Error(message.error || `build worker for ${job.name} failed`)
        workerFailure.remoteStack = message.errorStack || null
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

    async function onExit(code, signal, output) {
      if (stallTimer) clearInterval(stallTimer)
      if (budgetTimer) clearTimeout(budgetTimer)
      await relays
      if (!running.delete(row.id)) return
      activeCount = Math.max(0, activeCount - 1)
      if (!workerFailure && !cancelled && (code || signal)) {
        // A worker that died WITHOUT reporting leaves this as the only account,
        // and on its own it says nothing: "exited with code 1" is what the
        // observer saw, not what happened. The worker's own last output is the
        // explanation, and it otherwise goes only to a process log that rotates
        // in minutes -- on 2026-09-13 the cause of one such exit was already
        // unrecoverable eight minutes later.
        //
        // The signal matters as much as the code: a thrown error and the kernel
        // reclaiming memory both arrive here, and they are indistinguishable
        // without it.
        const how = signal ? `killed by ${signal}` : `exited with code ${code}`
        const lastWords = output?.trim()
        workerFailure = new Error(lastWords
          ? `build worker for ${job.name} ${how}. Its last output:\n${lastWords}`
          : `build worker for ${job.name} ${how}, and produced no output to explain it`)
      }
      const completion = transition(async () => {
        await settle(
          row,
          cancelled ? 'killed' : workerFailure ? 'failed' : 'complete',
          workerFailure
            ? {
                error: workerFailure.message,
                errorStack: workerFailure.remoteStack || workerFailure.stack,
                exitCode: code,
                ...(budgetExceeded ? { reason: 'build-time-budget' } : {}),
              }
            : cancelled
              ? { reason: job.cancelReason || 'cancelled', exitCode: code }
              : { exitCode: code },
        )
        await drain()
      })
      await completion
    }

    // The row is in `running` BEFORE the transport is awaited: the worker can
    // exit (fork failure, crash at boot) while start() is suspended on the
    // initial scheduling class, and onExit settles only rows it finds here. A
    // cancel landing in that window marks the job and is applied to the real
    // handle as soon as start() resolves.
    let handle = null
    const entry = {
      ...job,
      viewed: isViewed,
      osPriority,
      handle: null,
      cancel(reason = 'cancelled') {
        cancelled = true
        job.cancelReason = reason
        handle?.cancel()
      },
    }
    running.set(row.id, entry)
    handle = await transport.start({
      ...job,
      projectsDir: getProjectsDir(),
      osPriority,
    }, { onMessage: relay, onError: error => logError(job.name, error), onExit })
    entry.handle = handle
    if (cancelled) handle.cancel(job.cancelReason || 'cancelled')
  }

  // Re-assert every running build's OS priority against CURRENT viewing — the
  // promotion path. A background build that became viewed changes scheduling
  // class in place:
  // same process, same slot, same rendered units, no cancel, no restart, no
  // freeze. A viewed build left behind is demoted. Steady state costs one
  // presence scan per running job; a failed change remains mismatched and is
  // retried on the next viewing notification or unit boundary.
  //
  // Each outcome is returned for the caller to log; failure leaves the build
  // running in its current class and is never substituted with a restart.
  async function reprioritizeRunning() {
    if (typeof getIsViewed !== 'function') return []
    const changes = []
    for (const [id, job] of running) {
      let isViewed
      try {
        isViewed = (await getIsViewed(job.name, job.documentRoot || '')) === true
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

  function admitBuild(project, { revision, document = '', daemonId, branch = 'main', kind = 'build' }, { retryTerminal = false } = {}) {
    if (!project || !revision || !daemonId || !branch) return Promise.reject(new Error('project, revision, daemonId, and branch are required'))
    // The Git HTTP receive path and the daemon's explicit admission message can
    // name the same proposal. Once that exact row exists, admission is already
    // durable; making the duplicate wait behind the project's publication lock
    // can withhold its acknowledgement for the whole build and make the daemon
    // time out after the revision has been accepted successfully.
    //
    // A requested retry of a terminal row is the only duplicate that still has
    // work to do, so it stays on the serialized path below.
    const existing = store.get(project, revision, document)
    const retryingTerminal = existing && retryTerminal && ['complete', 'failed', 'killed'].includes(existing.state)
    if (existing && !retryingTerminal) {
      // These are the ordinary admission side effects, not proof that the row
      // still needs admission. Keep them on the queue transition chain, but do
      // not put the daemon's acknowledgement behind the publication lock.
      // Thinning and draining ride the per-project coalescer: every proposal
      // ref re-admits, and each one enqueueing its own O(pendings²) thin is
      // what cubed chain load under a ref backlog.
      void transition(async () => {
        await recordAdmission(jobFromRow(existing))
        if (!['complete', 'failed', 'killed'].includes(existing.state)) {
          requestPostAdmit(project)
        }
      }).catch(error => logError(project, error))
      return Promise.resolve(existing)
    }
    return serializeProject(project, () => transition(async () => {
      let admittedRow = store.get(project, revision, document)
      if (admittedRow && retryTerminal && ['complete', 'failed', 'killed'].includes(admittedRow.state)) {
        store.removeTerminalRevision(project, revision, document)
        admittedRow = null
      }
      let fastRefusal = null
      if (!admittedRow) {
        const fractionalPriority = random()
        if (!(fractionalPriority >= 0 && fractionalPriority < 1)) throw new Error('build queue random source must return a value in [0, 1)')
        const head = await getCurrentHead(project)
        const valid = !head || await isAncestor(head, revision, project)
        admittedRow = store.admit({
          project, revision, document, daemonId, branch, kind, fractionalPriority,
          state: valid ? 'pending' : 'killed',
          reason: valid ? null : 'needs-rebase',
        }).row
        if (!valid) fastRefusal = { reason: 'needs-rebase', stage: 'at-admission', head }
      }
      await recordAdmission(jobFromRow(admittedRow))
      // A refusal is a disposition too: without this the revision keeps the
      // `pending` build phase the admission just wrote and reads `building`
      // forever, for a build that was never going to run.
      if (fastRefusal) await recordDisposition(jobFromRow(admittedRow), 'killed', fastRefusal)
      // The ack resolves after a LINEAR thin and a foreground drain — never
      // after the full O(pendings²) thin, which held new-row acks 108–450s
      // (measured 2026-10-01, daemon RPC abandoned at 15s). Neither inline
      // step is ever skipped for queued background work: the drain starts
      // this admission's viewed work before its ack, and the full thin runs
      // only as bounded low chunks behind every high op. Single admission
      // still thins-then-starts before its ack, which is the tested contract.
      if (!['complete', 'failed', 'killed'].includes(admittedRow.state)) {
        await thinLinearVsTip(project)
        await drain()
        requestPostAdmit(project)
      }
      return admittedRow
    }))
  }

  async function publishedHeadChanged(project, head) {
    return transition(async () => {
      await killNeedingRebase(project, head)
      await drain()
      requestPostAdmit(project)
    })
  }

  async function recover() {
    return transition(() => drain())
  }

  async function killBuild(project) {
    return transition(async () => {
      for (const row of store.list('pending', project)) await settle(row, 'killed', { reason: 'cancelled', pending: true })
      for (const job of running.values()) if (job.name === project) job.cancel()
    })
  }

  async function killAllDispatchedBuilds() {
    shuttingDown = true
    for (const job of running.values()) job.cancel()
  }

  async function removeProject(project) {
    return transition(async () => {
      for (const job of running.values()) if (job.name === project) job.cancel('project-deleted')
      const removed = store.removeProject(project)
      await drain()
      return removed
    })
  }

  const isBuilding = project => store.list().some(row => row.project === project && ['pending', 'running'].includes(row.state))
  const isBuildKindPending = (project, kind = 'build') => store.list().some(row => (
    row.project === project && row.kind === kind && ['pending', 'running'].includes(row.state)
  ))
  const inspect = () => ({
    pending: store.list('pending').map(jobFromRow),
    running: store.list('running').map(row => {
      const job = jobFromRow(row)
      const live = running.get(row.id)
      if (live) {
        job.viewed = live.viewed
        job.osPriority = live.osPriority
      }
      return job
    }),
    ring: store.ring(),
    all: store.list().map(jobFromRow),
  })

  return {
    admitBuild,
    cancelSupersededRunning,
    publishedHeadChanged,
    requestAggregate,
    reprioritizeRunning,
    recover,
    killBuild,
    killAllDispatchedBuilds,
    removeProject,
    isBuilding,
    isBuildKindPending,
    inspect,
    store,
  }
}

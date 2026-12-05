export const NO_CAP = null

function bindingsForDaemon(processBindings, daemonKey) {
  const rows = []
  for (const row of processBindings) {
    if (!row || !row.tmuxSession) continue
    if (daemonKey && row.daemonKey !== daemonKey) continue
    rows.push(row)
  }
  return rows
}

function seenAt(row) {
  const value = Date.parse(row?.lastSeen || row?.updatedAt || '')
  return Number.isFinite(value) ? value : 0
}

// One awake agent per live tmux session: the binding that currently occupies it.
//
// A binding records a session by name, and names are reused -- `fleet-dev` and
// `fleet-chief` are stable seats that many successive processes have held. So
// "this binding's session name is live" is true of every binding that ever held
// the name, including ones whose process exited weeks ago. Occupancy is what
// separates them: the most recently seen binding on a live session is the one
// running in it, and the rest are history that happens to share a name.
export function awakeLocalAgentBindings({ processBindings = [], sessionNames = [], daemonKey = null } = {}) {
  const live = new Set(sessionNames)
  const occupant = new Map()
  for (const row of bindingsForDaemon(processBindings, daemonKey)) {
    if (!live.has(row.tmuxSession)) continue
    const held = occupant.get(row.tmuxSession)
    if (!held || seenAt(row) > seenAt(held)) occupant.set(row.tmuxSession, row)
  }
  return [...occupant.values()]
}

// Callers supply sessions whose runtime was verified, including unjoined or
// unbound runtimes. A live pane alone can be a bare diagnostic shell.
//
// `probed: false` means the tmux probe failed. Returning 0 there would read as
// an empty box and let every launch through, so it returns null and the caller
// refuses instead.
export function countAwakeLocalAgents({ sessionNames = [], probed = true } = {}) {
  if (!probed) return null
  return new Set(sessionNames).size
}

// Bots are continuity infrastructure: the fleet's lint, grammar, nobody, todd
// and dev seats are meant to outlast the agents around them. A ceiling that can
// refuse a bot's restart takes one down for as long as the box stays full, and
// takes it down silently, which is the opposite of what a bot is for. They still
// count toward the cap -- they are real load on the box, and the number should
// say so -- but a bot launch is never the one that gets refused.
export function isBotLaunch({ kind = null, harness = null } = {}) {
  const bot = value => String(value || '').trim().toLowerCase() === 'bot'
  return bot(kind) || bot(harness)
}

export function agentCapFromConfig(config) {
  const value = config?.agentCap
  if (value === undefined || value === null) return NO_CAP
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`daemon.yaml: agentCap must be a non-negative integer or absent (got ${JSON.stringify(value)})`)
  }
  return value
}

// What `tlda agent cap [N|none]` was asked to do.
//
// A missing positional is `null`, not `undefined`, so a truthiness or
// `=== undefined` test reads a bare `tlda agent cap` as "set the cap to
// nothing" and writes 0 into daemon.yaml. A read command must never write, so
// absence is checked explicitly and is the only thing that yields `read`.
export function agentCapCommandPlan(positional) {
  if (positional === null || positional === undefined || positional === '') return { action: 'read' }
  const raw = String(positional).trim()
  if (raw.toLowerCase() === 'none') return { action: 'clear' }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`agent cap takes a non-negative whole number or \`none\` (got ${JSON.stringify(positional)})`)
  }
  return { action: 'set', cap: Number(raw) }
}

export function agentCapRefusal(operation, {
  cap = NO_CAP, awake = null, daemonKey = null, probeError = null,
  runtimeSessions = [], launches = [], uncertain = [], observedAt = null,
} = {}) {
  if (cap === NO_CAP) return null
  const where = daemonKey || 'this daemon'
  const evidence = ` Runtime sessions: ${runtimeSessions.join(', ') || '(none)'}. `
    + `In-flight launches: ${launches.join(', ') || '(none)'}. `
    + `Uncertain probes: ${uncertain.join('; ') || probeError || '(none)'}.`
    + (observedAt ? ` Observed at ${observedAt}.` : '')
  if (awake === null) {
    return `${operation} refused: agent cap is ${cap} and the runtime/tmux probe for ${where} failed, `
      + 'so the number of awake agents is unknown. An unknown count is refused rather than '
      + `read as an empty box.${evidence}`
  }
  if (awake < cap) return null
  return `${operation} refused: ${awake} slot${awake === 1 ? '' : 's'} occupied on ${where}, cap is ${cap}. `
    + 'Nothing was queued — this launch is declined, not deferred. '
    + `Hibernate one, or raise the ceiling with \`tlda agent cap ${awake + 1}\`.${evidence}`
}

// Reservations exist only while actual launch calls are in progress. They are
// not mint rows, and have no durable or timeout-based afterlife. Serialize the
// probe and reservation together, never the process launch itself.
export function createAgentCapGate({
  readCap, probe, daemonKey,
  terminate = null,
  runtimeTimeoutMs = 5 * 60_000,
  runtimePollMs = 500,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const inFlight = new Set()
  let checking = Promise.resolve()
  function underAdmissionLock(execute) {
    const attempt = checking.then(execute)
    checking = attempt.catch(() => {}) // A refusal must not poison later admission.
    return attempt
  }
  // Called only while holding the admission mutex. A census and all removals
  // based on it must precede the next admission's census as one operation.
  async function observeRuntimesLocked() {
    const state = await probe()
    const names = new Set(state.names || [])
    for (const slot of inFlight) {
      if (!slot.stopping && slot.session && names.has(slot.session)) {
        slot.observed = true
        inFlight.delete(slot)
      } else if (slot.retained && state.panesProbed && (slot.paneId
        ? !(state.paneIds || []).includes(slot.paneId)
        : !(state.sessionNames || []).includes(slot.session))) {
        // A later successful census can establish the absence that a failed
        // cleanup probe could not. Never substitute a failed probe for this.
        slot.terminated = true
        inFlight.delete(slot)
      }
    }
    return state
  }
  const observeRuntimes = () => underAdmissionLock(observeRuntimesLocked)
  function takeSlot(operation, launch) {
    const timeoutMs = typeof runtimeTimeoutMs === 'function' ? runtimeTimeoutMs() : runtimeTimeoutMs
    const slot = { operation, name: launch.name || null, session: null, paneId: null, starting: false, observed: false, retained: false, terminated: false, deadline: now() + timeoutMs }
    inFlight.add(slot)
    async function stopAndVerify(reason, force = false) {
      const stopping = await underAdmissionLock(() => {
        if (slot.terminated || !slot.starting || (!force && slot.observed)) return false
        slot.stopping = true
        slot.observed = false
        inFlight.add(slot)
        return true
      })
      if (!stopping) return
      let outcome
      try {
        outcome = await terminate?.({ session: slot.session, paneId: slot.paneId })
      } catch (error) {
        outcome = { confirmedGone: false, reason: error.message }
      }
      if (!outcome?.confirmedGone) {
        await underAdmissionLock(() => {
          slot.retained = true
          slot.retainedReason = outcome?.reason || 'no verified termination result'
        })
        throw Object.assign(new Error(
          `${reason} Termination of this launch's pane ${slot.paneId || '(unobserved)'} in ${slot.session} could not be verified: `
          + `${outcome?.reason || 'no verified termination result'}. Its cap reservation is retained.`,
        ), { code: 'launch-termination-unverified', reservationRetained: true })
      }
      await underAdmissionLock(() => {
        slot.terminated = true
        slot.retained = false
        inFlight.delete(slot)
      })
    }
    async function accountForFailure() {
      if (slot.observed || slot.terminated || !slot.starting) return
      let probeError = null
      try { await observeRuntimes() } catch (error) { probeError = error.message }
      if (!slot.observed && !slot.terminated) {
        await stopAndVerify(`${operation} failed before its harness was observed.${probeError ? ` Census failed: ${probeError}.` : ''}`)
      }
    }
    // One session holds at most one starting or retained reservation. A
    // retained slot names a session whose cleanup could not be verified; a
    // second launch into that session can only fail the same way and would
    // hold a second slot for the same pane, so it is refused before it starts.
    function claimSession(session) {
      for (const other of inFlight) {
        if (other === slot || other.session !== session || !(other.retained || other.starting)) continue
        throw Object.assign(new Error(
          `${operation} refused: tmux session ${session} already holds a cap reservation from `
          + `${other.operation} ${other.name || '(unnamed)'}`
          + (other.retained
            ? ` whose termination could not be verified (${other.retainedReason}). It is released when a census shows `
              + `${other.paneId ? `pane ${other.paneId}` : `session ${session}`} gone.`
            : ' that is still starting.'),
        ), { code: 'launch-session-reserved' })
      }
      slot.session = session
    }
    return {
      setSession: claimSession,
      markStarting: session => { claimSession(session); slot.starting = true },
      // The launcher declined without creating or respawning a pane, so this
      // launch owns nothing in the session and has nothing to terminate.
      markNotStarted: () => { if (!slot.paneId) slot.starting = false },
      setPane: paneId => { slot.paneId = paneId; slot.starting = true },
      release: () => underAdmissionLock(() => { if (!slot.retained) inFlight.delete(slot) }),
      accountForFailure,
      async fail(error) {
        if (error?.reservationRetained) throw error
        try { await accountForFailure() } catch (cleanupError) {
          cleanupError.message = `${error.message} ${cleanupError.message}`
          cleanupError.cause = error
          throw cleanupError
        }
        throw error
      },
      async waitForRuntime() {
        if (readCap() === NO_CAP) return // Unlimited launches retain their existing return behavior.
        if (!slot.session) return // No process was created (for example an already-live legacy spawn).
        while (!slot.observed) {
          const state = await observeRuntimes()
          if (slot.observed) return
          const remaining = slot.deadline - now()
          if (remaining <= 0) {
            await stopAndVerify(`${operation} exceeded its ${timeoutMs}ms runtime-observation deadline.`, true)
            throw Object.assign(new Error(
              `${operation} gave up waiting for a verified harness runtime in ${slot.session} after ${timeoutMs}ms. `
              + `Runtime sessions: ${(state.names || []).join(', ') || '(none)'}. `
              + `Uncertain probes: ${(state.uncertain || []).join('; ') || '(none)'}. `
              + `Observed at ${state.observedAt || new Date(now()).toISOString()}.`,
            ), { code: 'launch-runtime-unobserved' })
          }
          await sleep(Math.min(runtimePollMs, remaining))
        }
      },
    }
  }
  function reserve(operation, launch = {}) {
    // No cap means no reservation, observation wait, or launch cleanup added
    // by this gate. Preserve the uncapped path, including its errors.
    if (readCap() === NO_CAP) return Promise.resolve(null)
    return underAdmissionLock(async () => {
      const cap = readCap()
      if (cap === NO_CAP) return null
      // One agent has at most one runtime, so its launches hold at most one
      // slot. A second launch of an agent already in flight was taking another:
      // at 2026-12-05T05:11Z three wakes of classroom-deputy-sol held three of
      // mini:testing's 24, and the cap refused everyone else. Refused before
      // it takes a slot, saying which launch holds it.
      const holder = launch.name ? [...inFlight].find(slot => slot.name === launch.name) : null
      if (holder) {
        throw Object.assign(new Error(
          `${operation} ${launch.name} refused: ${holder.operation} ${launch.name} is already in flight `
          + `${holder.session ? `[${holder.session}]` : '[session not assigned]'}`
          + `${holder.retained ? `, its termination unverified (${holder.retainedReason})` : ''}. `
          + 'One agent holds at most one launch slot.',
        ), { code: 'launch-agent-in-flight' })
      }
      // Bots share the mutex but bypass refusal; they remain exempt at a full cap.
      if (!isBotLaunch(launch)) {
        const state = await observeRuntimesLocked()
        const runtimes = new Set(state.names || [])
        const pending = [...inFlight].filter(slot => !slot.session || !runtimes.has(slot.session))
        const refusal = agentCapRefusal(operation, {
          cap,
          awake: state.probed ? runtimes.size + pending.length : null,
          daemonKey,
          runtimeSessions: [...runtimes],
          launches: pending.map(slot => `${slot.operation} ${slot.name || '(unnamed)'}${slot.session ? ` [${slot.session}]` : ' [session not assigned]'}`),
          uncertain: [...(state.uncertain || []), ...pending.filter(slot => slot.retained).map(slot => `${slot.session}: termination unverified (${slot.retainedReason})`)],
          observedAt: state.observedAt,
        })
        if (refusal) throw Object.assign(new Error(refusal), { code: 'cap-refused' })
      }
      return takeSlot(operation, launch)
    })
  }
  async function run(operation, launch, execute) {
    const slot = await reserve(operation, launch)
    if (!slot) return execute(null)
    try {
      const result = await execute(slot)
      await slot.waitForRuntime()
      return result
    } catch (error) {
      return await slot.fail(error)
    } finally { await slot.release() }
  }
  // A census on request: the running sessions, and how many slots are taken
  // (running agents plus launches still in flight) against the cap.
  function census() {
    return underAdmissionLock(async () => {
      const state = await observeRuntimesLocked()
      const names = new Set(state.names || [])
      const pending = [...inFlight].filter(slot => !slot.session || !names.has(slot.session))
      return { probed: !!state.probed, names: [...names], awake: names.size + pending.length, cap: readCap() }
    })
  }
  return { reserve, run, census }
}

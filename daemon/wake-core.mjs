// Waking an agent is daemon-owned because the daemon knows whether it started a
// process. It is ALL this does.
//
// Notification is the channel's, end to end: server -> the agent's MCP -> the
// agent. This module used to carry a second route — `tell()` typing
// `params.notify_text` into the pane, on three branches where the process was
// already alive, which is not a wake in any sense. Skip, 14:06:23: "why are we
// pushing notifications to the demon ever? We don't. That's a rule."
//
// A wake now says nothing about messages. The agent comes up, calls `login()`,
// and the server hands over the mail — which is what makes it impossible for a
// notification to be lost in two places instead of one.
export function createDaemonWakeCore({
  store,
  processAlive,
  processDaemonKey = null,
  replaceProcess = null,
  targetDaemonKey = null,
  resumeSession,
  retryPolicy = null,
  recoverExistingRuntime = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  return async function wake(input) {
    const params = input && typeof input === 'object' ? input : { fleet_id: input }
    const identifier = params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name
    if (!identifier) throw new Error('wake requires a local mint, fleet, or friendly-name identifier')
    let facts = store.resolve(identifier)
    if (!facts) throw new Error(`no daemon mint facts for ${identifier}`)
    // `processAlive` reads `processState.tmux_session`, so on a row that has no
    // process state it answers false for a reason that has nothing to do with
    // whether a process is running. Ask the bounded sources first. A rebind
    // adopts the runtime that is already up -- that agent is awake, which is
    // what the wake was for -- and a hold refuses rather than relaunching over
    // it. Anything else falls through to the unchanged wake below.
    if (recoverExistingRuntime && !facts.joinedAt) {
      const recovery = await recoverExistingRuntime(facts)
      if (recovery?.action === 'hold') {
        throw new Error(`wake refused for mint ${facts.mintId}: ${recovery.reason} (${recovery.session || (recovery.sessions || []).join(', ') || 'no session named'})`)
      }
      // `rebound` and `enriched` differ in what the recovery had to find -- a
      // runtime, or the binding for the one already recorded -- and not at all
      // in what has to be true afterwards. Both are confirmed the same way,
      // against the facts the recovery produced.
      if (recovery?.action === 'rebound' || recovery?.action === 'enriched') {
        // Confirm against what the rebind actually wrote, never against the row
        // this call started from. The pre-recovery `facts` carry no process
        // state -- that absence is the whole reason the recovery ran -- so
        // asking `processAlive` about them answers a question about a stale
        // row, and answering it `false` was how the wake path reported failure
        // over a runtime it had just successfully adopted.
        //
        // The write is checked before the runtime, so a rebind that did not
        // land cannot ride out on the recovery's earlier observation. A live
        // probe taken before a failed write is not evidence that the mint is
        // now bound to anything.
        const rebound = recovery.facts || null
        const reboundSession = rebound?.processState?.tmux_session || null
        if (!reboundSession) {
          throw new Error(
            `wake could not rebind mint ${facts.mintId}: the recovery adopted ${recovery.session || 'a live runtime'} `
            + 'but no process state was recorded for it',
          )
        }
        if (!await processAlive(rebound)) {
          throw new Error(`wake rebound mint ${facts.mintId} to ${reboundSession}, but no live runtime was confirmed there`)
        }
        // The join is the third thing that has to be true afterwards, and the
        // rebind does not complete it. recordProcess joins through recordSession,
        // and when no session identity was recorded or observed -- no login, no
        // transcript discovery -- join() binds the grant and the route and then
        // returns without marking the mint joined. The row it leaves behind has
        // a live tmux session and no registry row, so nobody can address it, and
        // this line used to answer `ok: true, alreadyAlive: true` for exactly
        // that. Same shape as the never-joined check below, one branch up: the
        // recovery adopted a runtime, not an agent.
        if (!rebound.joinedAt) {
          throw new Error(
            `wake rebound mint ${facts.mintId} to ${reboundSession}, but the mint never joined: no session identity was recorded, `
            + `so no registry row exists for ${rebound.fleetId || facts.fleetId || '(no fleet id)'}. `
            + 'It cannot be addressed until it logs in; wake cannot complete a join.',
          )
        }
        facts = rebound
        return { ok: true, alreadyAlive: true, rebound: true, ...(recovery.action === 'enriched' ? { enriched: true } : {}), ...facts }
      }
    }
    // A mint with facts but no session is not unresumable — it is the partially
    // minted agent: the daemon prepared it, the launch recipe is on disk, and no
    // harness ever logged in to produce a session id. Finishing that is what the
    // stored recipe is for, and it is the same call resume already makes, with
    // `resumeId` null instead of a session to attach to.
    //
    // Skip, 2026-08-12 00:12 EDT: "the idea is, like, mint would finish minting a
    // fucking agent that was, like, partially minted" — with "wake is idempotent,
    // that's the design" (08-09 23:24) already true of everything below this line.
    //
    // Without a recipe there is nothing to finish, and that is the real
    // unresumable case. Three mints hit the old throw on 08-12 alone.
    //
    // Relaunching cannot double-start: the daemon calls resumeSession with
    // `exactTmuxSession`, so the session name is derived from the mint rather
    // than made unique, and launchMintProcess refuses a session that already has
    // a live harness runtime. A concurrent finish fails closed at the launcher.
    if (!facts.sessionId && !facts.launchRecipe) {
      throw new Error(`mint ${facts.mintId} is not resumable: no session_id and no launch recipe`)
    }

    const retry = retryPolicy?.(facts) || {}
    const retryAttempts = Math.max(1, Number(retry.attempts) || 1)
    const attempts = params.wait_until_complete ? Infinity : retryAttempts
    const confirmAttempts = Math.max(1, Number(retry.confirmAttempts) || Number(retry.attempts) || 1)
    const delayForAttempt = attempt => params.wait_until_complete
      ? Math.min(30_000, 500 * (2 ** Math.min(attempt, 6)))
      : Math.max(0, Number(retry.delayMs) || 0)
    const wait = async attempt => {
      const delayMs = delayForAttempt(attempt)
      if (delayMs > 0) await sleep(delayMs)
    }

    // Newly launched bots can exit during imports just as an existing bot can
    // disappear during a wake. Both must satisfy the same confirmation policy.
    const confirmRuntime = async currentFacts => {
      let confirmed = await processAlive(currentFacts)
      if (confirmed && retry.confirmExisting) {
        for (let attempt = 1; attempt < confirmAttempts; attempt += 1) {
          await wait(attempt)
          confirmed = await processAlive(currentFacts)
          if (!confirmed) break
        }
      }
      return confirmed
    }
    let alive = await confirmRuntime(facts)
    if (alive) {
      if (!params.takeover_existing) {
        // `processAlive` answers "is a harness runtime in that tmux session",
        // which is a question about a process, not about an agent. A mint whose
        // process is up but which never completed its join has no registry row,
        // so nobody can address it, delegate to it, or wake it — and this line
        // used to answer `ok: true, alreadyAlive: true` for exactly that.
        //
        // It was the third surface reporting health over one absence in a single
        // morning: the mint returned success, the delegate returned success, and
        // then the wake being used as a workaround for both returned success.
        // The roster alone said the true thing — "a resolvable name with no row
        // is a missing agent, not a missing name".
        //
        // `joinedAt` is a fact rather than a proxy: mint-core sets it only after
        // bindSeat succeeds and COALESCE keeps it, so a returning agent always
        // carries it and only a never-joined mint lacks it.
        //
        // Relaunching is not the remedy — the process is already up, so the
        // launcher would refuse it — and wake cannot make a harness log in. All
        // this can do is stop claiming it worked, which is the whole ask.
        //
        // Deliberately only this branch. The takeover paths below replace the
        // process and resume, so they have somewhere to go; I have no evidence
        // about a never-joined takeover and am not guessing at one here.
        if (!facts.joinedAt) {
          throw new Error(
            `mint ${facts.mintId} has a live process that never joined: no registry row for ${facts.fleetId || '(no fleet id)'}. `
            + 'It cannot be addressed until it logs in; wake cannot complete a join.',
          )
        }
        return { ok: true, alreadyAlive: true, ...facts }
      }
      if (!targetDaemonKey || !processDaemonKey || !replaceProcess) {
        throw new Error(`mint ${facts.mintId} takeover is not configured on this daemon`)
      }
      const liveDaemonKey = await processDaemonKey(facts)
      if (liveDaemonKey === targetDaemonKey) {
        return { ok: true, alreadyAlive: true, ...facts }
      }
      if (!liveDaemonKey) {
        throw new Error(`mint ${facts.mintId} takeover refused: live process has no daemon ownership`)
      }
      if (!await replaceProcess(facts)) {
        throw new Error(`mint ${facts.mintId} takeover failed to terminate ${liveDaemonKey}`)
      }
      if (await processAlive(facts)) {
        throw new Error(`mint ${facts.mintId} takeover left ${liveDaemonKey} alive`)
      }
    }
    let resumed = null
    let resumeError = null
    let runtimeConfirmed = false
    // The process facts as they stand now, replaced by each attempt's result.
    // A partial mint starts with none, and the confirmation below reads the
    // recorded session -- so confirming against `facts` asked about the row the
    // wake began with and reported "did not produce a live runtime" for a
    // resume that had just produced one. The store is only written after
    // confirmation, which is why the freshest facts have to be carried here.
    let latestProcess = facts.processState || null
    let launchReturnedProcess = false
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // A process returned by this request may become ready during the retry
      // delay. Confirm it before another launch can count it against the cap.
      if (launchReturnedProcess) {
        runtimeConfirmed = await confirmRuntime({ ...facts, processState: latestProcess })
        if (runtimeConfirmed) break
      }
      launchReturnedProcess = false
      params.onLifecycleEvent?.('wake-attempt', {
        local_agent_id: facts.mintId,
        fleet_id: facts.fleetId || null,
        name: facts.friendlyName || null,
        attempt: attempt + 1,
      })
      try {
        const attemptResult = await resumeSession(facts, params)
        if (attemptResult?.tmux_session || attemptResult?.tmuxSession) {
          latestProcess = attemptResult
          launchReturnedProcess = true
        }
        // Keep the receipt paired with the process we will confirm. Callers
        // that return no process facts still get their original resume result.
        if (launchReturnedProcess || !resumed) resumed = attemptResult
        resumeError = null
      } catch (error) {
        resumeError = error
      }
      // Terminal errors end the loop after one attempt.
      // Permanent (stale session: the transcript is in no config base) will
      // fail identically on every attempt — retrying it is the storm, not
      // diligence. A cap refusal is transient (a slot can free a second
      // later) but names its own reason, so hammering it is equally
      // pointless: report what it said and let the caller decide. The launch
      // layer marks the first `.permanent`, the daemon the second
      // `cap-refused`. The runtime gate has already exhausted its observation
      // deadline when it gives up; retrying that verdict forever hides failure
      // from the CLI and its supervisor. Other errors keep retrying as before.
      if (resumeError?.permanent || resumeError?.code === 'cap-refused'
        || resumeError?.code === 'launch-runtime-unobserved') break
      runtimeConfirmed = await confirmRuntime(latestProcess === facts.processState ? facts : { ...facts, processState: latestProcess })
      if (runtimeConfirmed) break
      if (retry.confirmExisting && !resumeError && attempt + 1 >= retryAttempts) {
        const session = latestProcess?.tmux_session || latestProcess?.tmuxSession || '(no session returned)'
        resumeError = new Error(`wake failed for ${facts.mintId} after ${attempt + 1} attempts: `
          + `the last launch returned ${session}, but no live runtime remained through confirmation. `
          + `Observed at ${new Date().toISOString()}.`)
        break
      }
      if (attempt + 1 < attempts) {
        params.onLifecycleEvent?.('wake-deferred', {
          local_agent_id: facts.mintId,
          fleet_id: facts.fleetId || null,
          name: facts.friendlyName || null,
          attempt: attempt + 1,
          reason: resumeError?.message || 'runtime not yet live',
          retry_in_ms: delayForAttempt(attempt + 1),
        })
        await wait(attempt + 1)
      }
    }
    if (!runtimeConfirmed) {
      // A permanent error already names the agent, the session, and the
      // bases searched, and a cap refusal already names its count and
      // ceiling; wrapping either in the generic runtime sentence would bury
      // the diagnosis it carries. Re-raise it as the wake's verdict.
      if (resumeError?.permanent || resumeError?.code === 'cap-refused'
        || resumeError?.code === 'launch-runtime-unobserved') throw resumeError
      const detail = resumeError?.message ? `: ${resumeError.message}` : ''
      throw new Error(`wake did not produce a live runtime for ${facts.mintId}${detail}`)
    }
    // A runtime came up but the launch reported a failure after starting it --
    // for Codex, a login kickoff that never reached the composer. The process
    // is real, so this is not a failed wake; but it is not an agent coming up
    // either, since nothing will log in. It used to fall through to
    // `alreadyAlive` (nothing returned, so nothing "resumed"), which is false
    // twice over: the process was just started, and the error was discarded.
    if (resumeError) {
      return { ok: true, resumed: true, incomplete: resumeError.message, ...facts, ...(latestProcess || {}) }
    }
    if (!resumed) {
      return { ok: true, alreadyAlive: true, ...facts }
    }
    let current = store.updateProcessState(facts.mintId, resumed)
    // When a wake moved the transcript (e.g. a seat move between Claude lanes),
    // the launch result reports the new session_path; carry it into the mint
    // row too so daemon_mints.session_path stays aligned with the ledger.
    const resumedSessionPath = resumed.session_path || resumed.sessionPath || null
    if (resumedSessionPath && resumedSessionPath !== current?.sessionPath && typeof store.updateSessionFacts === 'function') {
      current = store.updateSessionFacts(facts.mintId, { sessionPath: resumedSessionPath })
    }
    return {
      ok: true,
      resumed: true,
      ...(alive ? { takenOver: true } : {}),
      ...current,
      ...resumed,
    }
  }
}

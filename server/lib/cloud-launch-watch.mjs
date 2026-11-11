// Follows a launched cloud session until it joins (cloud-launch.mjs returns
// as soon as the routine fires and the agent is claimed). Without this, a
// session that failed to start left its claimed agent pending for good and
// the launcher only ever heard "it joins the fleet when the session starts":
// on 2026-11-11 one session's setup script failed ten seconds in, and another
// started but its tlda MCP server never ran, and neither was reported.
//
// At each check: if the agent has logged in (it has a daemon route), the
// watch ends. If the session failed (the provider's failed bucket, or an
// initialization error), the claimed agent is retired and the launcher is
// told the provider's category. After the last check a session that is
// running but has not joined is reported, and its agent left as it is.

export const LAUNCH_CHECKS_MS = [30_000, 90_000, 180_000, 300_000, 600_000]

export function createCloudLaunchWatch({ machines = {}, readSessionState, fleetStore, retire, notify,
  checksMs = LAUNCH_CHECKS_MS, setTimer = setTimeout, log = console.warn }) {
  // One watch per agent: a retried launch request returns the same launch.
  const watching = new Set()
  return function watch({ machine, session, agentId, name, launchedBy, sessionUrl }) {
    const accountContext = machines[machine]?.accountContext
    if (!accountContext || typeof readSessionState !== 'function' || watching.has(agentId)) return
    watching.add(agentId)
    let index = 0
    let pending = false
    const startedAt = Date.now()

    async function check() {
      pending = false
      const route = await fleetStore.getAgentDaemonRoute?.(agentId)
      if (route) return
      let state = null
      try {
        ;({ state } = await readSessionState(accountContext, session))
      } catch (error) {
        log(`[cloud-launch-watch] ${agentId} session ${session}: state unread: ${error?.message || error}`)
      }
      if (state && (state.bucket === 'failed' || state.initErrorKind)) {
        const why = state.initErrorKind ? `failed to initialize (${state.initErrorKind})` : `failed (${state.session || 'status unknown'})`
        await retire(agentId, `cloud-session-${state.initErrorKind || 'failed'}`)
        await notify(launchedBy, `**\`${name}\` did not start** — its cloud session ${sessionUrl} ${why}, so it will not join. Its agent ${agentId} is retired.`,
          { type: 'cloud_launch_failed', agent_id: agentId, session_id: session, reason: state.initErrorKind || state.bucket })
        return
      }
      index += 1
      if (index < checksMs.length) { schedule(); return }
      const minutes = Math.round((Date.now() - startedAt) / 60_000)
      await notify(launchedBy, `**\`${name}\` has not joined** — its cloud session ${sessionUrl} is ${state?.session || 'in an unknown state'} ${minutes} minutes after launch, and its agent ${agentId} has not logged in. The session is running without the tlda MCP server, or cannot reach the fleet.`,
        { type: 'cloud_launch_not_joined', agent_id: agentId, session_id: session, session_status: state?.session || null })
    }

    function schedule() {
      pending = true
      const delay = checksMs[index] - (index ? checksMs[index - 1] : 0)
      const timer = setTimer(() => {
        check()
          .catch(error => log(`[cloud-launch-watch] ${agentId}: ${error?.message || error}`))
          .finally(() => { if (!pending) watching.delete(agentId) })
      }, delay)
      timer?.unref?.()
    }
    schedule()
  }
}

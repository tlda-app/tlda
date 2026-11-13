import { canonicalCloudSession, canonicalCloudSessionForProvider, cloudSessionFleetId, isCloudSessionIdForProvider } from '../../shared/cloud-session-identity.mjs'

// Which agent a cloud session joins as, and the claim of that row.
//
// Trust is the tailnet's, as for local agents: nothing here proves that a
// caller owns a session. What it enforces is that one row stays one session's
// under one configured cloud machine — a derived id never lands on an unrelated
// or retired row, and a rejoin cannot move the agent to another account.
export function createCloudJoin({ machines = {}, fleetStore, readSession }) {
  const claims = new Map()

  async function verifyOwnership(session, fromMachine, toMachine) {
    if (typeof readSession !== 'function') throw new Error('Native session access verification is unavailable; association unchanged')
    if ((machines[fromMachine]?.provider || 'claude') !== 'claude' || (machines[toMachine]?.provider || 'claude') !== 'claude') {
      throw new Error('Native session access verification is only supported for Claude cloud machines; association unchanged')
    }
    const [target, current] = await Promise.all([
      readSession(machines[toMachine].accountContext, session),
      readSession(machines[fromMachine].accountContext, session),
    ])
    if (target.status !== 200 || target.sessionId !== session || current.status !== 404) {
      throw new Error(`Cloud account ownership not verified for ${session}: target ${toMachine} HTTP ${target.status}, exact session ${target.sessionId === session}; current ${fromMachine} HTTP ${current.status}; association unchanged`)
    }
  }

  async function check(session, machine, verifyRecordedOwner = false) {
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw new Error(`${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    const provider = machines[machine]?.provider || 'claude'
    if (!isCloudSessionIdForProvider(session, provider)) {
      throw new Error(provider === 'muse' ? 'a Muse cloud session id is required' : 'a cloud session id (session_…) is required')
    }
    const canonicalSession = canonicalCloudSessionForProvider(session, provider)
    const derivedId = cloudSessionFleetId(canonicalSession, provider)
    // The row that recorded this session, whatever its id; else the id the
    // session derives, which must not already belong to anyone.
    const recorded = await fleetStore.getAgentsByCloudSession(canonicalSession)
    if (recorded.length > 1) throw new Error(`cloud session ${session} is recorded on ${recorded.length} agents (${recorded.map(row => row.id).join(', ')})`)
    const holder = recorded[0] || await fleetStore.getAgent(derivedId)
    const agentId = holder?.id || derivedId
    if (holder && !recorded.length) throw new Error(`${agentId} is an existing agent that did not join from cloud session ${session}`)
    if (holder?.dead) throw new Error(`${agentId} for cloud session ${session} was retired; reanimate it to rejoin`)
    const heldMachine = holder?.metadata?.cloud_machine ?? null
    // Joined means the reservation finished, not only that the claim wrote its
    // shell: mint-shell marks the row once its subscriptions are written. A
    // claim interrupted before that is reserved again rather than skipped.
    const joined = !!holder?.metadata?.mintSubscriptionsWrittenAt
    if (holder && heldMachine !== machine) {
      const canVerify = verifyRecordedOwner && joined && Object.hasOwn(machines, heldMachine) && typeof readSession === 'function'
        && (machines[heldMachine]?.provider || 'claude') === 'claude' && provider === 'claude'
      if (!canVerify) {
        throw new Error(`${agentId} joined under cloud machine ${heldMachine}, not ${machine}`)
      }
      // A retained worker may still name its previous machine after the
      // operator corrected its account. Resolve only its existing identity;
      // this never changes the association, route or subscriptions. Claims do
      // not enter this path. Both configured accounts are checked afresh.
      await verifyOwnership(canonicalCloudSession(session), machine, heldMachine)
      const refreshed = await check(session, heldMachine)
      if (refreshed.agentId !== agentId || !refreshed.joined) throw new Error('Cloud identity changed during owner verification; no identity was returned')
      return refreshed
    }
    return { agentId, holder, joined }
  }

  // Serialized per agent id across the check and the first write, so two
  // sessions whose derived ids collide cannot both pass an absent-row check.
  async function claim(agentId, session, machine) {
    const previous = claims.get(agentId) || Promise.resolve()
    let release
    const mine = new Promise(done => { release = done })
    const queued = previous.then(() => mine)
    claims.set(agentId, queued)
    await previous
    try {
      const result = await check(session, machine)
      if (result.agentId !== agentId) throw new Error(`cloud session ${session} joins as ${result.agentId}, not ${agentId}`)
      const provider = machines[machine]?.provider || 'claude'
      const canonicalSession = canonicalCloudSessionForProvider(session, provider)
      if (!result.holder) {
        await fleetStore.upsertAgent({ id: agentId, friendly_name: null, labels: [], dead: false, human: false,
          registered_at: new Date().toISOString(), last_seen: new Date().toISOString(),
          metadata: { kind: provider, shell: true, cloud_session_id: canonicalSession, cloud_machine: machine } })
      }
      return result
    } finally {
      release()
      if (claims.get(agentId) === queued) claims.delete(agentId)
    }
  }

  return {
    identity: async (session, machine) => { const { agentId, joined } = await check(session, machine, true); return { agent_id: agentId, joined } },
    claim,
    // Explicit operator correction; ordinary claims retain their refusal. Proof
    // is obtained here from both deployment-owned accounts, never the caller.
    async reassociate({ agentId, sessionId, fromMachine, toMachine, apply = false }) {
      if (fromMachine === toMachine || !Object.hasOwn(machines, toMachine)) throw new Error('A different configured target cloud machine is required')
      if (!Object.hasOwn(machines, fromMachine)) throw new Error(`${JSON.stringify(fromMachine ?? null)} is not a configured cloud machine`)
      if ((machines[fromMachine]?.provider || 'claude') !== 'claude' || (machines[toMachine]?.provider || 'claude') !== 'claude') {
        throw new Error('Native session access verification is only supported for Claude cloud machines; association unchanged')
      }
      const { agentId: recordedId } = await check(sessionId, fromMachine)
      if (recordedId !== agentId) throw new Error('The exact session is not recorded on the requested agent')
      const route = await fleetStore.getAgentDaemonRoute(agentId)
      if (!route?.daemon_key?.startsWith(`${fromMachine}:`)) throw new Error('Current cloud route does not match the expected account; association unchanged')
      const session = canonicalCloudSession(sessionId)
      await verifyOwnership(session, fromMachine, toMachine)
      const result = { agentId, sessionId: session, fromMachine, toMachine, targetStatus: 200, currentStatus: 404, applied: false }
      if (apply) {
        await fleetStore.reassociateCloudAgent({ agentId, sessionId: session, fromMachine, toMachine, expectedRoute: route.daemon_key })
        result.applied = true
      }
      return result
    },
  }
}

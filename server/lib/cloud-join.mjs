import { canonicalCloudSession, cloudSessionFleetId, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// Which agent a Claude cloud session joins as, and the claim of that row.
//
// Trust is the tailnet's, as for local agents: nothing here proves that a
// caller owns a session. What it enforces is that one row stays one session's
// under one configured cloud machine — a derived id never lands on an unrelated
// or retired row, and a rejoin cannot move the agent to another account.
export function createCloudJoin({ machines = {}, fleetStore }) {
  const claims = new Map()

  async function check(session, machine) {
    if (!isCloudSessionId(session)) throw new Error('a cloud session id (session_…) is required')
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw new Error(`${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    // The row that recorded this session, whatever its id; else the id the
    // session derives, which must not already belong to anyone.
    const recorded = await fleetStore.getAgentsByCloudSession(canonicalCloudSession(session))
    if (recorded.length > 1) throw new Error(`cloud session ${session} is recorded on ${recorded.length} agents (${recorded.map(row => row.id).join(', ')})`)
    const holder = recorded[0] || await fleetStore.getAgent(cloudSessionFleetId(session))
    const agentId = holder?.id || cloudSessionFleetId(session)
    if (holder && !recorded.length) throw new Error(`${agentId} is an existing agent that did not join from cloud session ${session}`)
    if (holder?.dead) throw new Error(`${agentId} for cloud session ${session} was retired; reanimate it to rejoin`)
    const heldMachine = holder?.metadata?.cloud_machine ?? null
    if (holder && heldMachine !== machine) throw new Error(`${agentId} joined under cloud machine ${heldMachine}, not ${machine}`)
    // Joined means the reservation finished, not only that the claim wrote its
    // shell: mint-shell marks the row once its subscriptions are written. A
    // claim interrupted before that is reserved again rather than skipped.
    return { agentId, holder, joined: !!holder?.metadata?.mintSubscriptionsWrittenAt }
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
      if (!result.holder) {
        await fleetStore.upsertAgent({ id: agentId, friendly_name: null, labels: [], dead: false, human: false,
          registered_at: new Date().toISOString(), last_seen: new Date().toISOString(),
          metadata: { kind: 'claude', shell: true, cloud_session_id: canonicalCloudSession(session), cloud_machine: machine } })
      }
      return result
    } finally {
      release()
      if (claims.get(agentId) === queued) claims.delete(agentId)
    }
  }

  return {
    identity: async (session, machine) => { const { agentId, joined } = await check(session, machine); return { agent_id: agentId, joined } },
    claim,
  }
}

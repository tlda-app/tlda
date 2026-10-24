import { canonicalCloudSession, cloudSessionFleetId, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// Starts a new Claude cloud session under a configured cloud machine's account
// and claims the agent it will join as, so the launcher learns the id at once
// and the name it asked for is the agent's. The session joins by itself when it
// starts (scripts/claude-cloud-worker/join.mjs); nothing here waits for that.
export function createCloudLaunch({ machines = {}, fleetStore, queueCli, cloudJoin, formatCollisions = rows => JSON.stringify(rows) }) {
  return async function launch({ machine, name, prompt }) {
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw new Error(`${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    if (typeof name !== 'string' || !name.trim()) throw new Error('a name is required')
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('a first prompt is required: a launched session runs it as its first turn')
    const collisions = await fleetStore.checkNameAvailable([name], { asFriendlyName: true })
    if (collisions.length) throw new Error(`name "${name}" is unavailable: ${formatCollisions(collisions)}`)

    // Same executor as a wake: arguments as an array, the prompt on stdin. The
    // description is prefixed so no name can read as a session id or URL,
    // which --cloud would attach to instead of creating.
    const argv = ['-p', '--cloud', `tlda ${name}`, '--output-format', 'json']
    const response = await queueCli({ accountContext: machines[machine].accountContext, argv, stdin: prompt })
    let body = null
    try { body = JSON.parse(response.stdout) } catch { /* reported below */ }
    if (response.exitCode !== 0 || body?.ok === false || !isCloudSessionId(body?.session_id)) {
      throw new Error(`claude ${argv.join(' ')} under ${machine} did not report a new session (exit ${response.exitCode}; stdout ${JSON.stringify(String(response.stdout).slice(0, 500))}; stderr ${JSON.stringify(String(response.stderr ?? '').slice(0, 500))})`)
    }
    const session = canonicalCloudSession(body.session_id)
    const agentId = cloudSessionFleetId(session)
    await cloudJoin.claim(agentId, session, machine)
    // The session may already have joined under its default name.
    const row = await fleetStore.getAgent(agentId)
    if (row?.friendly_name !== name) await fleetStore.renameAgentFriendlyName(agentId, name, { reason: 'cloud-launch' })
    return { agent_id: agentId, name, session_id: session, session_url: `https://claude.ai/code/${session}` }
  }
}

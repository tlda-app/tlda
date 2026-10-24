import { canonicalCloudSession, cloudSessionFleetId, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// Provider output in an error: bounded, one line, no control characters.
const excerpt = value => JSON.stringify([...String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()].slice(0, 300).join(''))

// What the CLI said when it reported no session: its own error field when it
// answered in JSON, else an excerpt of what it printed.
function cliAnswer(response, body) {
  if (body && typeof body === 'object') return `ok=${JSON.stringify(body.ok ?? null)} error=${excerpt(body.error ?? body.message ?? '')}`
  return `stdout ${excerpt(response.stdout)}; stderr ${excerpt(response.stderr)}`
}

// Starts a new Claude cloud session under a configured cloud machine's account
// and claims the agent it will join as, so the launcher learns the id at once
// and the name it asked for is the agent's. The session joins by itself when it
// starts (scripts/claude-cloud-worker/join.mjs); nothing here waits for that.
// One attempt: nothing here retries, because a retry after an uncertain answer
// could start a second session.
export function createCloudLaunch({ machines = {}, fleetStore, queueCli, cloudJoin, formatCollisions = rows => JSON.stringify(rows) }) {
  // Names with a launch in flight, so two requests for one name cannot both
  // pass the availability check and each start a session.
  const launching = new Set()

  return async function launch({ machine, name, prompt }) {
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw new Error(`${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    if (typeof name !== 'string' || !name.trim()) throw new Error('a name is required')
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('a first prompt is required: a launched session runs it as its first turn')
    if (launching.has(name)) throw new Error(`name "${name}" is unavailable: another launch under it is in progress`)
    launching.add(name)
    try {
      const collisions = await fleetStore.checkNameAvailable([name], { asFriendlyName: true })
      if (collisions.length) throw new Error(`name "${name}" is unavailable: ${formatCollisions(collisions)}`)

      // Same executor as a wake: arguments as an array, the prompt on stdin. The
      // description is prefixed so no name can read as a session id or URL,
      // which --cloud would attach to instead of creating.
      const argv = ['-p', '--cloud', `tlda ${name}`, '--output-format', 'json']
      let response
      try {
        response = await queueCli({ accountContext: machines[machine].accountContext, argv, stdin: prompt })
      } catch (error) {
        throw new Error(`launch outcome unknown: claude ${argv.join(' ')} under ${machine} gave no answer (${error.code || error.signal || error.message}); a session may have been created and was not retried`)
      }
      let body = null
      try { body = JSON.parse(response.stdout) } catch { /* reported below */ }
      if (response.exitCode !== 0 || body?.ok === false || !isCloudSessionId(body?.session_id)) {
        throw new Error(`claude ${argv.join(' ')} under ${machine} did not report a new session (exit ${response.exitCode}; ${cliAnswer(response, body)})`)
      }

      const session = canonicalCloudSession(body.session_id)
      const agentId = cloudSessionFleetId(session)
      const sessionUrl = `https://claude.ai/code/${session}`
      try {
        await cloudJoin.claim(agentId, session, machine)
        // The session may already have joined under its default name.
        const row = await fleetStore.getAgent(agentId)
        if (row?.friendly_name !== name) await fleetStore.renameAgentFriendlyName(agentId, name, { reason: 'cloud-launch' })
      } catch (error) {
        throw new Error(`launched ${sessionUrl}, but its registration as ${agentId} named "${name}" is incomplete: ${error.message}`)
      }
      return { agent_id: agentId, name, session_id: session, session_url: sessionUrl }
    } finally {
      launching.delete(name)
    }
  }
}

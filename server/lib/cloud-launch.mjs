import { canonicalCloudSession, cloudSessionFleetId, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// The shape of what a CLI printed, for the server log: lengths, which of the
// fields this code reads were present, and how many others there were. Never
// a value, nor an unrecognized key, either of which may hold submitted text.
const KNOWN_KEYS = ['ok', 'session_id', 'url', 'error']
function outputShape(response, body) {
  const json = body && typeof body === 'object' && !Array.isArray(body)
  const keys = json ? Object.keys(body) : []
  const fields = json ? `, JSON fields ${KNOWN_KEYS.filter(key => keys.includes(key)).join(',') || 'none'} known, ${keys.filter(key => !KNOWN_KEYS.includes(key)).length} other` : ', not JSON'
  return `stdout ${String(response.stdout ?? '').length} chars${fields}; stderr ${String(response.stderr ?? '').length} chars`
}

// Every launch failure is one of these categories, followed by what is known:
// exit code, session and agent ids, and whether a session may exist.
const failure = (category, detail) => new Error(`${category}: ${detail}`)

// Starts a new Claude cloud session under a configured cloud machine's account
// and claims the agent it will join as, so the launcher learns the id at once
// and the name it asked for is the agent's. The session joins by itself when it
// starts (scripts/claude-cloud-worker/join.mjs); nothing here waits for that.
// One attempt: nothing here retries, because a retry after an uncertain answer
// could start a second session.
export function createCloudLaunch({ machines = {}, fleetStore, queueCli, cloudJoin, formatCollisions = rows => JSON.stringify(rows), log = console.warn }) {
  // Names with a launch in flight, so two requests for one name cannot both
  // pass the availability check and each start a session.
  const launching = new Set()

  return async function launch({ machine, name, prompt, launchedBy }) {
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw failure('refused', `${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    if (typeof launchedBy !== 'string' || !launchedBy) throw failure('refused', 'a launch needs the logged-in identity that asked for it')
    if (typeof name !== 'string' || !name.trim()) throw failure('refused', 'a name is required')
    if (typeof prompt !== 'string' || !prompt.trim()) throw failure('refused', 'a first prompt is required: a launched session runs it as its first turn')
    if (launching.has(name)) throw failure('refused', `name "${name}" is unavailable: another launch under it is in progress`)
    launching.add(name)
    try {
      const collisions = await fleetStore.checkNameAvailable([name], { asFriendlyName: true })
      if (collisions.length) throw failure('refused', `name "${name}" is unavailable: ${formatCollisions(collisions)}`)

      // Same executor as a wake: arguments as an array, the prompt on stdin. The
      // description is prefixed so no name can read as a session id or URL,
      // which --cloud would attach to instead of creating.
      const argv = ['-p', '--cloud', `tlda ${name}`, '--output-format', 'json']
      const command = `claude ${argv.join(' ')} under ${machine}`
      let response
      try {
        response = await queueCli({ accountContext: machines[machine].accountContext, argv, stdin: prompt })
      } catch (error) {
        log(`[cloud-launch] ${command} gave no answer (${error.code || error.signal || 'no exit'})`)
        throw failure('unknown-outcome', `${command} gave no answer (${error.code || error.signal || 'no exit'}); a session may have been created; not retried`)
      }
      let body = null
      try { body = JSON.parse(response.stdout) } catch { /* judged below */ }
      const named = isCloudSessionId(body?.session_id) ? canonicalCloudSession(body.session_id) : null
      if (response.exitCode !== 0 || body?.ok === false || !named) {
        log(`[cloud-launch] ${command}: exit ${response.exitCode}; ${outputShape(response, body)}`)
        const answered = `${command} exited ${response.exitCode}${body?.ok === false ? ' answering ok=false' : ''}`
        // A named session may exist whatever else the answer said. It joins as
        // its derived id by itself if it does; it is not claimed or named here.
        if (named) throw failure('unknown-outcome', `${answered} but named session ${named} (https://claude.ai/code/${named}); if it exists it joins as ${cloudSessionFleetId(named)}; not claimed, not retried`)
        if (!body || typeof body !== 'object') throw failure('unknown-outcome', `${answered} without a JSON answer; a session may have been created; not retried`)
        throw failure('no-session', `${answered} and named no session`)
      }

      const session = named
      const agentId = cloudSessionFleetId(session)
      const sessionUrl = `https://claude.ai/code/${session}`
      try {
        await cloudJoin.claim(agentId, session, machine)
        // The session may already have joined under its default name.
        const row = await fleetStore.getAgent(agentId)
        if (row?.friendly_name !== name) await fleetStore.renameAgentFriendlyName(agentId, name, { actorId: launchedBy, reason: 'cloud-launch' })
        await fleetStore.updateAgentMeta(agentId, { launched_by: launchedBy })
      } catch (error) {
        throw failure('registration-incomplete', `launched ${sessionUrl}, but its registration as ${agentId} named "${name}" failed: ${error.message}`)
      }
      return { agent_id: agentId, name, session_id: session, session_url: sessionUrl, launched_by: launchedBy }
    } finally {
      launching.delete(name)
    }
  }
}

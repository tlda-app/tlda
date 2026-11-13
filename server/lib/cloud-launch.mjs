import { canonicalCloudSession, cloudSessionFleetId, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// The routine fire API's documented limit on `text`.
const MAX_PROMPT_CHARS = 65536
// The fire API's documented error types. Anything else in a response is
// reported as unknown_error, so no response text reaches an error or the log.
const ERROR_TYPES = new Set(['invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'rate_limit_error', 'api_error', 'overloaded_error'])

// The documented cause of a fire API refusal, read from its error message,
// which can tell apart what one error type covers (a 400 is a bad version
// header, an oversized text or a paused routine alike). Only the category is
// reported: the message itself is provider text that may echo what was sent.
export function providerCause(body) {
  const text = body?.error?.message
  if (typeof text !== 'string' || !text.trim()) return null
  // Each cause needs its own context, so a message that merely shares a word
  // ("not paused", a request id containing 65536, a count that "exceeds") is
  // other. The category is an inference from wording, and is reported as one.
  if (/\bpaused\b/i.test(text) && !/\b(?:not|isn't|is not|un)\s*paused\b/i.test(text)) return 'routine_paused'
  if (/\banthropic-version\b/i.test(text)) return 'unsupported_version'
  if (/\btext\b/i.test(text) && /\b65,?536\b|\btoo long\b/i.test(text)) return 'text_too_long'
  return 'other'
}

// Every launch failure is one of these categories, followed by what is known:
// HTTP status, error type, session and agent ids, and whether a session may
// exist, and the documented cause when the provider's message names one.
// Never the provider's message text or the prompt.
const failure = (category, detail) => new Error(`${category}: ${detail}`)

// Starts a new Claude cloud session by firing the cloud machine's launch
// routine (one new session per fire, in the environment the routine names)
// and claims the agent it will join as, so the launcher learns the id at once
// and the name it asked for is the agent's. The session joins by itself when it
// starts (scripts/claude-cloud-worker/join.mjs); nothing here waits for that.
// One attempt: the fire API has no idempotency key, so a retry after an
// uncertain answer could start a second session.
export function createCloudLaunch({ machines = {}, fleetStore, fireRoutine, cloudJoin, formatCollisions = rows => JSON.stringify(rows), log = console.warn }) {
  // Names with a launch in flight, so two requests for one name cannot both
  // pass the availability check and each start a session.
  const launching = new Set()

  return async function launch({ machine, name, prompt, launchedBy }) {
    if (typeof launchedBy !== 'string' || !launchedBy) throw failure('refused', 'a launch needs the logged-in identity that asked for it')
    if (typeof machine !== 'string' || !Object.hasOwn(machines, machine)) throw failure('refused', `${JSON.stringify(machine ?? null)} is not a configured cloud machine (server.yaml cloudMachines: ${Object.keys(machines).join(', ') || 'none'})`)
    if ((machines[machine]?.provider || 'claude') !== 'claude') {
      throw failure('refused', `cloud machine ${machine} uses provider "${machines[machine].provider}"; cloud_launch routines are only supported for provider "claude"`)
    }
    const routine = machines[machine].launch
    if (!routine) throw failure('refused', `cloud machine ${machine} has no launch routine (server.yaml cloudMachines.${machine}.launch)`)
    if (typeof name !== 'string' || !name.trim()) throw failure('refused', 'a name is required')
    if (typeof prompt !== 'string' || !prompt.trim()) throw failure('refused', 'a first prompt is required: a launched session runs it as its first turn')
    if (prompt.length > MAX_PROMPT_CHARS) throw failure('refused', `the first prompt is ${prompt.length} characters; the routine fire API accepts at most ${MAX_PROMPT_CHARS}`)
    if (launching.has(name)) throw failure('refused', `name "${name}" is unavailable: another launch under it is in progress`)
    launching.add(name)
    try {
      const collisions = await fleetStore.checkNameAvailable([name], { asFriendlyName: true })
      if (collisions.length) throw failure('refused', `name "${name}" is unavailable: ${formatCollisions(collisions)}`)

      const fire = `routine ${routine.routineId} for ${machine}`
      let response
      try {
        response = await fireRoutine({ routineId: routine.routineId, tokenEnv: routine.tokenEnv, text: prompt })
      } catch (error) {
        if (error.notSent) throw failure('refused', `${fire} was not fired: ${error.message}`)
        log(`[cloud-launch] ${fire} gave no answer (${error.code || error.name || 'no response'})`)
        throw failure('unknown-outcome', `${fire} gave no answer (${error.code || error.name || 'no response'}); a session may have been created; not retried`)
      }
      let body = null
      try { body = JSON.parse(response.body) } catch { /* judged below */ }
      // Any session id in the answer is kept, whatever else it says.
      const named = isCloudSessionId(body?.claude_code_session_id) ? canonicalCloudSession(body.claude_code_session_id) : null
      if (response.status !== 200 || body?.type !== 'routine_fire' || !named) {
        const errorType = body?.error === undefined ? null : ERROR_TYPES.has(body?.error?.type) ? body.error.type : 'unknown_error'
        const cause = response.status === 400 ? providerCause(body) : null
        const answered = `${fire} answered HTTP ${response.status}${errorType ? ` ${errorType}` : ''}${cause ? ` (likely cause: ${cause})` : ''}`
        log(`[cloud-launch] ${answered}${named ? ` naming ${named}` : ''}`)
        // A session it names may exist whatever the status. It joins as its
        // derived id by itself if it does; it is not claimed or named here.
        if (named) throw failure('unknown-outcome', `${answered} but named session ${named} (https://claude.ai/code/${named}); if it exists it joins as ${cloudSessionFleetId(named)}; not claimed, not retried`)
        if ([400, 401, 403, 404].includes(response.status)) throw failure('refused', `${answered}; no session was created`)
        if (response.status === 429) throw failure('refused', `${answered}; no session was created${response.retryAfter ? `; the fire limit resets after ${response.retryAfter}s` : ''}`)
        throw failure('unknown-outcome', `${answered}${response.status === 200 ? ' without a session id' : ''}; a session may have been created; not retried`)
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

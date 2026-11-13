import { createClaudeCloudDispatcher, newestUnreadEvent } from './claude-cloud-dispatch.mjs'
import { isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

// Claude cloud agents that joined as ordinary agents. Their daemon route names a
// configured cloud machine and their row carries the session they joined from.
// No daemon process exists to start one, so waking it queues a turn into that
// session under the account's own login — the same supported call a hosted
// Claude binding uses — rather than reporting a symptom nobody will act on.
export function createCloudMachineWake({ machines = {}, fleetStore, queueCli }) {
  // Null when the agent's route is not a configured Claude cloud machine. A
  // Claude cloud route without a joined session still answers, so its wake
  // fails by name. Muse cloud workers receive notices over /nats via their
  // in-VM listener rather than server-side CLI turn queuing.
  async function route(agentId) {
    const daemonRoute = await fleetStore.getAgentDaemonRoute(agentId)
    const machine = typeof daemonRoute?.daemon_key === 'string' ? daemonRoute.daemon_key.split(':')[0] : null
    if (!machine || !Object.hasOwn(machines, machine)) return null
    if ((machines[machine]?.provider || 'claude') !== 'claude') return null
    const metadata = (await fleetStore.getAgent(agentId))?.metadata || {}
    // The route is whatever the agent last logged in with; the account is only
    // the one its row joined under. A mismatch is reported, never followed.
    const problem = !isCloudSessionId(metadata.cloud_session_id) ? `agent routed to cloud machine ${machine} carries no joined cloud session`
      : metadata.cloud_machine !== machine ? `agent routed to cloud machine ${machine} joined under ${JSON.stringify(metadata.cloud_machine ?? null)}`
        : null
    return { machine, accountContext: machines[machine].accountContext, sessionId: problem ? null : metadata.cloud_session_id, problem }
  }

  async function notify(agentId, source = {}) {
    const target = await route(agentId)
    if (!target) return { ok: false, delivered: false, reason: 'not-a-cloud-machine-agent' }
    if (target.problem) return { ok: false, delivered: false, channel: 'claude-cloud-cli', reason: target.problem }
    const eventId = await newestUnreadEvent(fleetStore, agentId, source)
    if (!eventId) return { ok: false, delivered: false, channel: 'claude-cloud-cli', reason: 'no-unread-event' }
    let dispatch
    try {
      dispatch = await createClaudeCloudDispatcher({ fleetStore, queueCli,
        bindings: [{ recipientId: agentId, mode: 'cli', sessionId: target.sessionId, accountContext: target.accountContext }] }).notify(agentId, eventId)
    } catch (error) { return { ok: false, delivered: false, channel: 'claude-cloud-cli', reason: error.message } }
    return { ok: dispatch.state === 'queued', delivered: false, channel: 'claude-cloud-cli', status: dispatch.state, reason: dispatch.reason || null, dispatch }
  }

  return { route, notify }
}

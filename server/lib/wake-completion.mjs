import { wakeStartedLine } from '../../shared/wake-started.mjs'

// A wake that settled after its caller's reply window (performSpawnRelay
// await_ready): the outcome the reply could not carry, sent to the caller
// alone. Held in memory only: a server restart before the wake settles loses
// it, which the pending reply says. A send that fails is logged at error level
// with what it would have said.
export function deliverWakeCompletion(entry, { operationId, chat, log = console }) {
  if (entry?.kind !== 'spawn' || !entry.ownerId || entry.status !== 'completed') return Promise.resolve(false)
  const result = entry.result || {}
  const label = result.label || entry.meta?.name || entry.meta?.agentId || 'agent'
  const started = wakeStartedLine(label, result)
  const failed = error => {
    log.error(`[wake-completion] could not message ${entry.ownerId} the outcome of wake operation ${operationId} (${label}: ${started}): ${error?.message || error}`)
    return false
  }
  try {
    return Promise.resolve(chat(
      'fleet:tlda',
      entry.ownerId,
      `**wake completed** — \`${label}\`.\n\n${started}\n\noperation: \`${operationId}\` · mailbox: \`${entry.id}\``,
      { type: 'wake_completed', operation_id: operationId, mailbox_id: entry.id, agent_id: result.agentId || entry.meta?.agentId || null, already_alive: !!result.alreadyAlive },
    )).then(() => true, failed)
  } catch (error) {
    return Promise.resolve(failed(error))
  }
}

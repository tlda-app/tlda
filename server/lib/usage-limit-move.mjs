// Moving a usage-limited Claude agent to another account it can bill to.
//
// Which accounts still have usage is not recorded anywhere tlda reads, so it is
// inferred: an account has usage unless an agent currently on it is limited.
// An account with no awake agents on it therefore reads as having usage, and a
// move there can still meet a limit.
import { RUNTIME_STATUS } from '../../shared/fleet-runtime-status.mjs'

// The agents whose limit is evidence about their account: limited, alive, and
// not hibernating. A hibernating agent's refusal is never followed by activity,
// so it would hold its account "limited" long after the limit reset.
export function limitEvidenceAgents(agents, excludeId) {
  return (agents || []).filter(agent => agent?.id !== excludeId
    && agent?.usage_limit && !agent.dead && !agent.human
    && agent.runtime_status?.status !== RUNTIME_STATUS.HIBERNATING)
}

// The accounts that limited agents are on now, read from each agent's owning
// daemon (`agent-accounts`). An agent whose daemon cannot answer, or that has
// no recorded account, says nothing about any account.
export async function limitedAccounts(agents, accountsFor) {
  const names = new Set()
  await Promise.all(agents.map(async agent => {
    try {
      const reply = await accountsFor(agent)
      if (reply?.ok !== false && reply?.current) names.add(reply.current)
    } catch { /* unanswered: no evidence */ }
  }))
  return names
}

// The account to offer, or null. `choices` is the owning daemon's
// `agent-accounts` reply: no accounts means the agent has no Claude-native
// session to resume, so it cannot move.
export function usageLimitMoveTarget({ agent, choices, limited = new Set() }) {
  if (!agent?.usage_limit || agent.dead || agent.human) return null
  if (choices?.ok === false || !choices?.accounts?.length || !choices.current) return null
  return choices.accounts.find(choice => choice.name !== choices.current
    && choice.available && !limited.has(choice.name))?.name || null
}

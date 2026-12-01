// The composer's usage-limit notice names one agent: the first send target
// that is a live agent whose row carries `usage_limit` (server-derived from its
// newest events). Dead agents keep their own notice; humans have no limit.

export type UsageLimitedTarget = { id: string; name: string; at: string; text?: string }
export type UsageLimitAgentRow = {
  id: string
  dead?: boolean
  human?: boolean
  usage_limit?: { at?: string; text?: string } | null
}

export function usageLimitedTarget<A extends UsageLimitAgentRow>(
  sendTargets: string[],
  agents: A[],
  resolveTargetAgent: (label: string, agents: A[]) => A | null | undefined,
  displayName: (agent: A) => string,
): UsageLimitedTarget | null {
  for (const label of sendTargets) {
    const agent = resolveTargetAgent(label, agents)
    if (agent && !agent.dead && !agent.human && agent.usage_limit?.at) {
      return {
        id: agent.id,
        name: displayName(agent) || String(agent.id).replace('fleet:', ''),
        at: agent.usage_limit.at,
        ...(agent.usage_limit.text ? { text: agent.usage_limit.text } : {}),
      }
    }
  }
  return null
}

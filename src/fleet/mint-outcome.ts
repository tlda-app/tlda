export type MintOutcome = {
  status: 'spawning' | 'completed' | 'error' | 'unconfirmed'
  agentId?: string
  mailboxId?: string
  assignedName?: string
  errorMessage?: string
}

// A dispatcher acknowledgement reserves an identity; only the mailbox reports
// the launch outcome. Neither names nor models identify a particular request.
export function mintOutcome(result: any): MintOutcome {
  const identity = {
    agentId: result?.agent_id || result?.agentId || undefined,
    mailboxId: result?.mailbox_id || undefined,
    assignedName: result?.assigned_name || undefined,
  }
  if (result?.queued) return { ...identity, status: 'unconfirmed', errorMessage: 'Queued for delivery; launch not confirmed.' }
  if (result?.status === 'expired' || result?.expired || result?.status === 'unknown' || result?.status === 'indeterminate') {
    return { ...identity, status: 'unconfirmed', errorMessage: `Launch not confirmed; the agent may still arrive.${result?.error ? ` ${result.error}` : ''}` }
  }
  if (result?.ok === false || result?.status === 'failed') {
    return { ...identity, status: 'error', errorMessage: result?.error || result?.reason || 'Mint failed before the agent joined.' }
  }
  if (result?.status === 'completed' && identity.agentId) return { ...identity, status: 'completed' }
  if (result?.status === 'pending' && identity.mailboxId) return { ...identity, status: 'spawning' }
  return { ...identity, status: 'unconfirmed', errorMessage: 'No launch confirmation was returned.' }
}

export function confirmedMintAgent(outcome: MintOutcome, agents: any[]): any | undefined {
  if (outcome.status !== 'completed' || !outcome.agentId) return undefined
  return agents.find(agent => agent.id === outcome.agentId && !agent.dead && !agent.human && !agent.metadata?.shell)
}

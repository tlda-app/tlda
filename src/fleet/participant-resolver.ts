import { labelsForAgent } from '../../shared/fleet-labels.mjs'

export type ParticipantResolver = (value: unknown) => string | null

// Resolves a chat participant (id, friendly name or label) to the agent id it
// names. The indexes are built once per agent list: resolving each event by
// scanning every agent and rebuilding its label set was half of all JavaScript
// time in Skip's tab (401 of 805 sampled seconds, 2026-10-25), because the
// threads memo re-ran it per event and per recipient on every fleet update.
export function fleetParticipantResolver(
  agents: any[],
  myId: string | null,
  myName: string,
): ParticipantResolver {
  // First agent whose id or friendly name equals the value, as `find` returned.
  const direct = new Map<string, any>()
  // Agents answering to a label, counted; only a unique match resolves.
  const byLabel = new Map<string, { count: number; first: any }>()
  for (const agent of agents) {
    if (agent?.id && !direct.has(agent.id)) direct.set(agent.id, agent)
    if (agent?.friendly_name && !direct.has(agent.friendly_name)) direct.set(agent.friendly_name, agent)
    for (const label of labelsForAgent(agent)) {
      const hit = byLabel.get(label)
      if (hit) hit.count += 1
      else byLabel.set(label, { count: 1, first: agent })
    }
  }
  const resolved = new Map<string, string>()
  return (value: unknown) => {
    if (typeof value !== 'string' || !value) return null
    if (myId && (value === myId || value === myName)) return myId
    const known = resolved.get(value)
    if (known !== undefined) return known
    const agent = direct.get(value)
    let id: string
    if (agent?.id) id = agent.id
    else {
      const hit = byLabel.get(value)
      id = hit && hit.count === 1 && hit.first?.id ? hit.first.id : value
    }
    resolved.set(value, id)
    return id
  }
}

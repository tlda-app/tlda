import { pretty_name_plain_text } from '../../shared/pretty_name.mjs'

// The name an agent is shown by: its pretty name, else its friendly name, else
// its id. Kept apart from fleet-utils so it loads without the fleet store.
export function agentDisplayLabel(agent: any, _allAgents?: any[]): string {
  if (!agent) return '[unknown]'
  return (pretty_name_plain_text(agent.pretty_name ?? agent.friendly_name) || agent.id || '').replace(/^fleet:/, '')
}

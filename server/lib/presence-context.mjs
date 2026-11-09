// The agent-facing account of a human's presence, refreshed into the agent's
// context by its harness hooks (bin/claude-status-hook.mjs) so the agent does
// not reconstruct whether he is around from the last message it saw.
//
// One line, e.g.
//   [presence] Skip is here (browser open), viewing balancing-act@a1b2c3 p43; reported 8 s ago.
//   [presence] Skip is away (no app connection since 16:02 UTC).
//
// The human is the one this agent most recently exchanged messages with. Here
// and away come from open browser connections, so quiet reading counts as
// present. The viewing part is the same hint shown on his chat messages.
//
// `lineFor` returns the line when it differs from the last one delivered to
// that agent, or always when `force` is set (turn start, session start, after
// compaction). Ages are left out of that comparison: they change every second
// and say nothing new.

import { formatViewingHint } from '../../mcp-server/viewing-hint.mjs'

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s ago`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

function clock(ms) {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`
}

export function describePresence({ name, here, sinceMs = null, viewing = null, nowMs }) {
  if (!here) {
    const since = Number.isFinite(sinceMs) ? ` since ${clock(sinceMs)}` : ''
    return { key: `away`, line: `[presence] ${name} is away (no app connection${since}).` }
  }
  const hint = formatViewingHint(viewing).replace(/^ \[|\]$/g, '')
  if (!hint) return { key: 'here', line: `[presence] ${name} is here (browser open).` }
  const age = Number.isFinite(viewing?.updatedAt) ? `; reported ${ago(nowMs - viewing.updatedAt)}` : ''
  return { key: `here|${hint}`, line: `[presence] ${name} is here (browser open), ${hint}${age}.` }
}

const CONVERSATION_EVENT_TYPES = new Set(['chat', 'amend', 'delegate', 'report'])

// `lookupHuman(agentId, humanIds)` answers from the message history and takes
// most of a second for an agent with a long one, so it runs once per agent;
// `observe`, fed every stored event, keeps the answer current from then on.
export function createPresenceContext({ liveHumans, lookupHuman, isHere, presenceSince, viewingFor, now = Date.now }) {
  const humanIdByAgent = new Map() // agentId → id of the human it last exchanged messages with, or null
  const delivered = new Map() // agentId → `${humanId}|${key}` last handed to it

  function observe(event) {
    if (!CONVERSATION_EVENT_TYPES.has(event?.type) || !event.from_id) return
    const recipients = Array.isArray(event.recipients) ? event.recipients : []
    // The store's broadcast carries each participant's row as it was at insertion.
    const humanIds = new Set((event._filter_agents || []).filter(a => a.human && !a.dead).map(a => a.id))
    if (humanIds.has(event.from_id)) {
      for (const id of recipients) if (!humanIds.has(id)) humanIdByAgent.set(id, event.from_id)
      return
    }
    const human = recipients.find(id => humanIds.has(id))
    if (human) humanIdByAgent.set(event.from_id, human)
  }

  async function lineFor(agentId, { force = false } = {}) {
    const humans = await liveHumans()
    if (!humanIdByAgent.has(agentId)) humanIdByAgent.set(agentId, await lookupHuman(agentId, humans.map(h => h.id)))
    const human = humans.find(h => h.id === humanIdByAgent.get(agentId))
    if (!human) return null
    const here = isHere(human.id)
    const { key, line } = describePresence({
      name: human.friendly_name || human.id,
      here,
      sinceMs: here ? null : presenceSince(human.id),
      viewing: here ? viewingFor(human.id) : null,
      nowMs: now(),
    })
    const full = `${human.id}|${key}`
    if (!force && delivered.get(agentId) === full) return null
    delivered.set(agentId, full)
    return line
  }

  return { lineFor, observe }
}

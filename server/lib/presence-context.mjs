// The agent-facing account of a human's presence, refreshed into the agent's
// context by its harness hooks (server/lib/agent-hook.mjs) so the agent does
// not reconstruct whether he is around from the last message it saw.
//
// One line, e.g.
//   [presence] Skip is here (browser open), viewing balancing-act@a1b2c3 p43; chat with you in view; last input 40 s ago, reported 3 s ago.
//   [presence] Skip is away (no app connection since 16:02 UTC).
//
// The human is the one this agent most recently exchanged messages with. Here
// and away come from open browser connections, so quiet reading counts as
// present; his last pointer, keyboard or touch input is shown as evidence,
// not used to decide. The viewing part is the same hint shown on his chat
// messages; the browser also reports which agents' chats are on screen.
//
// `lineFor` returns the line when it differs from the last one delivered to
// that agent, or always when `force` is set (turn start, session start, after
// compaction). Ages are left out of that comparison: they change every second
// and say nothing new on their own.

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

export function describePresence({ name, here, sinceMs = null, viewing = null, agentId = null, nowMs }) {
  if (!here) {
    const since = Number.isFinite(sinceMs) ? ` since ${clock(sinceMs)}` : ''
    return { key: `away`, line: `[presence] ${name} is away (no app connection${since}).` }
  }
  const hint = formatViewingHint(viewing).replace(/^ \[|\]$/g, '')
  const chatInView = !!agentId && Array.isArray(viewing?.chatTargetsInView) && viewing.chatTargetsInView.includes(agentId)
  const parts = [hint && `, ${hint}`, chatInView && '; chat with you in view'].filter(Boolean).join('')
  const evidence = [
    Number.isFinite(viewing?.lastInputAtAny ?? viewing?.lastInputAt) && `last input ${ago(nowMs - (viewing.lastInputAtAny ?? viewing.lastInputAt))}`,
    Number.isFinite(viewing?.updatedAt) && `reported ${ago(nowMs - viewing.updatedAt)}`,
  ].filter(Boolean).join(', ')
  return {
    key: `here|${hint}|${chatInView}`,
    line: `[presence] ${name} is here (browser open)${parts}${evidence ? `; ${evidence}` : ''}.`,
  }
}

const CONVERSATION_EVENT_TYPES = new Set(['chat', 'amend', 'delegate', 'report'])

// `lookupHuman(agentId, humanIds)` answers from the message history and takes
// most of a second for an agent with a long one, so it runs once per agent;
// `observe`, fed every broadcast fleet event, keeps the answer current from
// then on. Chats reach it from the server's broadcast, not the store's
// listener: the chat path stores with notify off and broadcasts itself.
export function createPresenceContext({ liveHumans, lookupHuman, isHere, presenceSince, viewingFor, now = Date.now }) {
  const humanIdByAgent = new Map() // agentId → id of the human it last exchanged messages with, or null
  const delivered = new Map() // agentId → `${humanId}|${key}` last handed to it

  async function observe(event) {
    if (!CONVERSATION_EVENT_TYPES.has(event?.type) || !event.from_id) return
    const recipients = Array.isArray(event.recipients) ? event.recipients : []
    if (!recipients.length) return
    const humanIds = new Set((await liveHumans()).map(h => h.id))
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
      agentId,
      nowMs: now(),
    })
    const full = `${human.id}|${key}`
    if (!force && delivered.get(agentId) === full) return null
    delivered.set(agentId, full)
    return line
  }

  return { lineFor, observe }
}

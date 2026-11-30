import { labelsForAgent, evalExprDirectional } from './fleet-labels.mjs'

export const FLEET_TEAM_FROM_ROLE = 'team-from'
export const FLEET_TEAM_TO_ROLE = 'team-to'
export const FLEET_DESCENDANT_LABEL_PREFIX = 'descendant-of:'

export function fleetDescendantLabel(parentId) {
  return `${FLEET_DESCENDANT_LABEL_PREFIX}${parentId}`
}

/**
 * @param {any} filter
 * @param {{ agents?: any[] }} [options]
 */
export function fleetFilterSendTargets(filter, { agents = [] } = {}) {
  const seen = new Set()
  const targets = []
  for (const clause of filter || []) {
    for (const term of clause || []) {
      if (!Array.isArray(term)) continue
      const [role, label] = term
      if (role !== 'to' && role !== 'dm' && role !== FLEET_TEAM_TO_ROLE) continue
      const agent = agents.find(candidate => labelsForAgent(candidate).includes(label))
      const key = agent?.id || label
      if (seen.has(key)) continue
      seen.add(key)
      targets.push(label)
    }
  }
  return targets
}

/**
 * The composer's actual send list: an explicitly configured list wins
 * verbatim (returned as a copy, so callers cannot mutate the shape prop);
 * an absent/null list keeps legacy derived routing from the read filter.
 *
 * @param {string[] | null | undefined} explicitSendTargets
 * @param {any} filter
 * @param {{ agents?: any[] }} [options]
 */
export function resolveChatSendTargets(explicitSendTargets, filter, { agents = [] } = {}) {
  if (Array.isArray(explicitSendTargets)) return [...explicitSendTargets]
  return fleetFilterSendTargets(filter, { agents })
}

export function filterLabelsForAgent(agent, agents = []) {
  const labels = new Set(labelsForAgent(agent))
  if (!agent?.parent_agent_id) return [...labels]
  labels.add(agent.parent_agent_id)
  const parent = agents.find(candidate => candidate?.id === agent.parent_agent_id)
  if (parent?.friendly_name) labels.add(parent.friendly_name)
  const byId = new Map(agents.map(candidate => [candidate?.id, candidate]))
  const seen = new Set()
  let parentId = agent.parent_agent_id
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    labels.add(fleetDescendantLabel(parentId))
    parentId = byId.get(parentId)?.parent_agent_id || null
  }
  return [...labels]
}

// The set of labels a participant (an event's from/to/agent id) answers to.
// Label expansion has a single source of truth — `labelsForAgent` in
// shared/fleet-labels.mjs, the same function the server uses — so client and
// server agree on "does agent X carry label L". A bare id with no roster entry
// still answers to its own id (preserving the old `agentId === label` case).
function labelSetForParticipant(agentId, {
  agents = [], participantLabels = null, humanId = null, humanName = null,
} = {}) {
  if (!agentId) return new Set()
  const atEvent = participantLabels instanceof Map
    ? participantLabels.get(agentId)
    : participantLabels?.[agentId]
  if (atEvent) return new Set(atEvent)
  let agent = agents.find(a => a.id === agentId)
  if (!agent && humanId && agentId === humanId) {
    agent = { id: humanId, friendly_name: humanName || 'user', human: true, runtime_status: { kind: 'human', status: 'here' }, labels: [] }
  }
  return new Set(agent ? filterLabelsForAgent(agent, agents) : [agentId])
}

function agentMatchesLabel(agentId, label, context = {}) {
  return labelSetForParticipant(agentId, context).has(label)
}

function isHumanParticipant(agentId, context) {
  return agentMatchesLabel(agentId, context.humanId, context) ||
    (context.humanName ? agentMatchesLabel(agentId, context.humanName, context) : false)
}

// The agents an event was addressed to. Group send made this a SET: one event
// carries every recipient, a one-recipient message is an array of length 1, and
// there is no primary recipient. `agent`/`agent_id` remains the fallback for
// events that carry an actor but no explicit recipient (activity), which is what
// the old scalar `to` resolution did.
function recipientIds(event) {
  const ids = Array.isArray(event?.recipients) ? event.recipients.filter(Boolean) : []
  if (ids.length) return ids
  const actor = event?.agent || event?.agent_id || null
  return actor ? [actor] : []
}

function isDmWithTarget(event, targetLabel, context) {
  if (!event || !targetLabel) return false
  if (event._activity || event.type === 'activity') {
    // The target agent's OWN activity belongs in the "DM ⚒ / tools visible" rung
    // (dm, normal traffic). The quiet rung (dm-quiet) hides it via
    // quietTrafficSuppressesActivity at the render layer, NOT here — so this gate
    // must let it through, scoped strictly to the target's own activity. Other
    // agents' activity stays excluded from a DM filter.
    const actor = event.from || event.from_id || event.agent || event.agent_id || null
    return agentMatchesLabel(actor, targetLabel, context)
  }
  const from = event.from || event.from_id || event.agent
  const recipients = Array.isArray(event.recipients) ? event.recipients.filter(Boolean) : []
  const agent = event.agent || event.agent_id || null
  const fromHuman = isHumanParticipant(from, context)
  const toHuman = recipients.some(id => isHumanParticipant(id, context))
  const fromTarget = agentMatchesLabel(from, targetLabel, context)
  const toTarget = recipients.some(id => agentMatchesLabel(id, targetLabel, context)) ||
    agentMatchesLabel(agent, targetLabel, context)

  if (fromHuman && toTarget) return true
  if (fromTarget && toHuman) return true
  if (fromTarget && recipients.length === 0) return true
  return false
}

// Filter is DNF of terms: [[["to","skip"],["from","math"]]] or plain [["label"]] or null (match all).
// Term formats: [role, label] tuple (directional) or plain string (matches from OR to).
//
// The directional label matching is evaluated by the SHARED engine —
// `evalExprDirectional` from shared/fleet-labels.mjs, the same evaluator the
// server uses for wiretap (`to:`/`from:`/bare leaves) — so a `[role,label]`
// tuple and the server's `role:label` string expression resolve identically.
// We hand the evaluator a single-leaf AST node directly (not a constructed
// string) so labels containing spaces or `&|!()` can't be mis-tokenized. The
// only client-specific term is `dm`, an event-level predicate (it needs the
// human's identity and the from/to/empty-to shape) that has no server
// counterpart, so it stays a local pre-check rather than a shared leaf.
function leafNode(token) { return { t: 'lit', v: token } }

function senderId(event) {
  return event.from || event.from_id || event.agent || event.agent_id || null
}

export function matchesFleetFilter(filter, event, context = {}) {
  if (!event) return true  // broadcast (e.g. read-receipt refresh)
  if (!filter || filter.length === 0) return true
  // Unaddressed system notice. Tests the explicit recipient set, not
  // `recipientIds` — the actor fallback there must not make a system notice
  // look addressed.
  if ((event.from_id === 'system' || event.from === 'system') &&
      !(Array.isArray(event.recipients) && event.recipients.length)) return true
  // Accept the store's field names as well as the normalised ones. Events
  // reaching the SERVER come straight off fleet-store (from_id/to_id); events
  // reaching the CLIENT have been through convertChatEvent, which renames them
  // to from/to. Reading only the normalised pair made every server-side
  // evaluation resolve an undefined participant, so no name term could ever
  // match — eventsMatched stayed 0 across 1,620 live evaluations.
  // isDmWithTarget below already read both; this path did not. One file, two
  // conventions.
  const fromLabels = labelSetForParticipant(event.from || event.from_id || event.agent, context)
  // One event, many recipients: `to:` tests membership in the recipient SET, so
  // the recipient side of the directional context is the UNION of every
  // recipient's labels. Testing a single scalar here made a `to:` term match at
  // most one recipient per event, which silently hid group messages from every
  // filtered panel and every search.
  const toLabels = new Set()
  for (const id of recipientIds(event)) {
    for (const label of labelSetForParticipant(id, context)) toLabels.add(label)
  }
  const dirCtx = { fromLabels, toLabels }
  const matchTerm = (term) => {
    if (Array.isArray(term)) {
      const [role, label] = term
      if (role === 'dm') return isDmWithTarget(event, label, context)
      // A team is an agent and its native subagents (parent_agent_id lineage).
      // team-from tests the SENDER, team-to tests the RECIPIENT, so OR-ing the
      // two means "messages between the world and members of the team". team-to
      // used to test the sender as well, which made the pair asymmetric: a
      // message from outside the team TO a subagent matched nothing.
      const inTeam = (who) =>
        agentMatchesLabel(who, label, context) ||
        agentMatchesLabel(who, fleetDescendantLabel(label), context)
      if (role === FLEET_TEAM_FROM_ROLE) return inTeam(senderId(event))
      // One event, many recipients: the team is on the recipient side when ANY
      // recipient is in it.
      if (role === FLEET_TEAM_TO_ROLE) return recipientIds(event).some(inTeam)
      // [from,x] -> "from:x", [to,x] -> "to:x" leaf for the shared evaluator.
      return evalExprDirectional(leafNode(`${role}:${label}`), dirCtx)
    }
    // Plain string — bare leaf matches from OR to (shared evaluator semantics).
    return evalExprDirectional(leafNode(term), dirCtx)
  }
  return filter.some(clause => clause.every(matchTerm))
}

function termLabel(term) {
  return Array.isArray(term) ? term[1] : term
}

export function fleetFilterLabels(filter) {
  const labels = new Set()
  for (const clause of filter || []) {
    if (!Array.isArray(clause)) continue
    for (const term of clause) {
      const label = termLabel(term)
      if (!label) continue
      labels.add(label)
      if (Array.isArray(term) &&
          (term[0] === FLEET_TEAM_FROM_ROLE || term[0] === FLEET_TEAM_TO_ROLE)) {
        labels.add(fleetDescendantLabel(label))
      }
    }
  }
  return labels
}

// Resolve a DNF filter to the broad set of agent IDs needed to fetch history for
// events that might match the live display filter. The history endpoint only
// prefilters by "involves one of these agents", so include every referenced
// participant label instead of requiring one agent to satisfy an entire clause.
export function resolveFleetFilter(filter, { agents = [], humanId = null, humanName = null } = {}) {
  if (!filter) return new Set()
  const ids = new Set()
  const allAgents = [...agents]
  if (humanId && !allAgents.some(a => a.id === humanId)) {
    allAgents.push({ id: humanId, friendly_name: humanName || 'user', human: true, runtime_status: { kind: 'human', status: 'here' }, labels: [] })
  }
  const labels = fleetFilterLabels(filter)
  for (const label of labels) {
    if (label.startsWith('fleet:')) ids.add(label)
  }
  // Resolve a shared name to the LIVE holder. Skip's model: "dying makes the name
  // usable, it does not wipe it" — a dead agent keeps its name, so dead+live name
  // duplicates are the steady state. A label that ANY live agent carries must
  // resolve to the live holder(s) ONLY: a dead namesake keeping the same name
  // must not pull its (historical) thread into a filter aimed at the live agent
  // (that's what broke Skip's filter). A label with NO live holder still resolves
  // to the dead one, so a fully-dead name's history stays reachable. Ids are
  // unique, so explicit id-targeting is unaffected.
  const liveLabels = new Set()
  for (const a of allAgents) {
    if (a.dead) continue
    for (const l of filterLabelsForAgent(a, allAgents)) liveLabels.add(l)
  }
  for (const a of allAgents) {
    const agentLabels = filterLabelsForAgent(a, allAgents)
    const matched = [...labels].some(label =>
      agentLabels.includes(label) && (!a.dead || !liveLabels.has(label)))
    if (matched) ids.add(a.id)
  }
  return ids
}

export function buildFleetDmFilter(humanLabel, agentLabel) {
  if (!agentLabel) return []
  return [[['dm', agentLabel]]]
}

export function buildFleetAgentFilter(agentLabel) {
  if (!agentLabel) return []
  return [
    [['from', agentLabel]],
    [['to', agentLabel]],
  ]
}

function findAgentById(agents, id) {
  if (!id) return null
  return (agents || []).find(agent => agent?.id === id) || null
}

function isHumanAgentId(id, { agents = [], humanId = null } = {}) {
  if (!id) return false
  if (humanId && id === humanId) return true
  const agent = findAgentById(agents, id)
  return !!agent?.human || agent?.runtime_status?.kind === 'human'
}

export function fleetSearchResultParticipantLabel(result, participantId, context = {}) {
  if (!result || !participantId) return ''
  const liveAgent = findAgentById(context.agents, participantId)
  if (liveAgent?.friendly_name) return liveAgent.friendly_name

  if (participantId === (result.agentId || result.agent)) {
    const ownerName = result.agentNameNow || result.agentName
    if (ownerName) return ownerName
  }
  if (participantId === result.from) {
    const fromName = result.fromNameNow || result.fromName
    if (fromName) return fromName
  }
  if (participantId === result.to) {
    const toName = result.toNameNow || result.toName
    if (toName) return toName
  }
  return ''
}

export function fleetSearchResultTargetAgentLabel(result, context = {}) {
  if (!result) return ''
  const ownerId = result.agentId || result.agent || ''
  if (!isHumanAgentId(ownerId, context)) {
    const owningName = fleetSearchResultParticipantLabel(result, ownerId, context)
    if (owningName) return owningName
  }

  for (const participant of [result.from, result.to]) {
    if (isHumanAgentId(participant, context)) continue
    const participantName = fleetSearchResultParticipantLabel(result, participant, context)
    if (participantName) return participantName
  }

  return ''
}

export function fleetSearchResultAgentChatFilter(result, context = {}) {
  const label = fleetSearchResultTargetAgentLabel(result, context)
  return label ? buildFleetAgentFilter(label) : []
}

function canonicalFilter(filter) {
  if (!Array.isArray(filter)) return ''
  return filter
    .map(clause => Array.isArray(clause)
      ? clause.map(term => Array.isArray(term) ? `${term[0]}\0${term[1]}` : `any\0${term}`).sort().join('\u0001')
      : '')
    .sort()
    .join('\u0002')
}

export function sameFleetFilter(a, b) {
  return canonicalFilter(a) === canonicalFilter(b)
}

export function quietTrafficSuppressesActivity(filter, trafficMode) {
  if (trafficMode !== 'quiet') return false
  return Array.isArray(filter) && filter.some((clause) =>
    Array.isArray(clause) && clause.some((term) => Array.isArray(term) && term[0] === 'dm')
  )
}

// What the quiet rung hides: tool calls and reasoning. What the agent wrote in
// its terminal stays, because an agent often addresses the person there
// instead of in chat (Skip, 2026-11-14, chat#10481280: "I must get terminal
// text for all agents. Because they sometimes think that's a communication to
// me.").
export function quietTrafficHidesEvent(event) {
  return Boolean(event && (event.type === 'activity' || event._activity) && !event._isText)
}

// The "Chat only" rung (trafficMode 'chat' on a DM filter): messages only. It
// hides every activity row, the agent's terminal prose included, and the
// terminal rows. It is an added choice the reader picks; the quiet rung above
// and the default keep terminal text as chat#10481280 requires.
export function chatOnlyTrafficSuppressesRows(filter, trafficMode) {
  if (trafficMode !== 'chat') return false
  return Array.isArray(filter) && filter.some((clause) =>
    Array.isArray(clause) && clause.some((term) => Array.isArray(term) && term[0] === 'dm')
  )
}

export function chatOnlyTrafficHidesEvent(event) {
  if (!event) return false
  if (event.type === 'activity' || event._activity) return true
  return event.type === 'terminal_attention' || event.type === 'terminal_card'
}

function dmTrafficModeFor(trafficMode) {
  if (trafficMode === 'quiet') return 'dm-quiet'
  if (trafficMode === 'chat') return 'dm-chat'
  return 'dm'
}

function inferFleetComposerTrafficModeFromFilter(filter, trafficMode) {
  if (!Array.isArray(filter)) return 'custom'
  const dmLabel = filter.length === 1 &&
    Array.isArray(filter[0]) &&
    filter[0].length === 1 &&
    Array.isArray(filter[0][0]) &&
    filter[0][0][0] === 'dm'
      ? filter[0][0][1]
      : ''
  if (dmLabel) return dmTrafficModeFor(trafficMode)

  const labels = new Set()
  for (const clause of filter) {
    if (!Array.isArray(clause) || clause.length !== 1 || !Array.isArray(clause[0])) return 'custom'
    const [role, label] = clause[0]
    if (role !== 'from' && role !== 'to') return 'custom'
    labels.add(label)
  }
  const roles = new Set(filter.map((clause) => clause[0][0]))
  return filter.length === 2 && labels.size === 1 && roles.has('from') && roles.has('to') ? 'agent' : 'custom'
}

export function classifyFleetComposerTrafficMode(filter, trafficMode, humanLabel, agentLabel) {
  if (!agentLabel) return inferFleetComposerTrafficModeFromFilter(filter, trafficMode)
  if (sameFleetFilter(filter, buildFleetDmFilter(humanLabel, agentLabel))) {
    return dmTrafficModeFor(trafficMode)
  }
  if (sameFleetFilter(filter, buildFleetAgentFilter(agentLabel))) return 'agent'
  return 'custom'
}

// Tap order follows the rail left to right: Chat only, DM, DM tools, All.
export function nextFleetComposerTrafficMode(currentMode) {
  if (currentMode === 'dm-chat') return 'dm-quiet'
  if (currentMode === 'dm-quiet') return 'dm'
  if (currentMode === 'dm') return 'agent'
  if (currentMode === 'agent') return 'dm-chat'
  return 'dm-quiet'
}

export function filterForFleetComposerTrafficMode(mode, humanLabel, agentLabel) {
  return mode === 'agent'
    ? buildFleetAgentFilter(agentLabel)
    : buildFleetDmFilter(humanLabel, agentLabel)
}

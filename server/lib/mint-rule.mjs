// Whether a paper agent may message, delegate to, or append to the task of
// another agent.
//
// Skip, 2026-11-24 1:42 AM (chat#10710640): "If you minted them, they're
// yours. If you didn't, they're mine, and you don't talk to them without my
// instruction." Guidance alone did not hold, so the server refuses the send.
// Scope is paper agents (an agent labelled with a LaTeX project), as he said
// it; the way through is his instruction named by its chat id on its own line,
// `on: chat#<id>`.
//
// Always allowed: a person; a bot; an agent the sender minted; the agent that
// minted the sender or delegated it an open task; the holder of the `chief`
// label; an agent that wrote to the sender first.

const INSTRUCTION_LINE = /^[ \t]*on:[ \t]*chat#(\d+)[ \t]*$/im

export const CHIEF_LABEL = 'chief'

/** The `on: chat#<id>` line a send names his instruction with, or null. */
export function instructionEventId(text) {
  const match = INSTRUCTION_LINE.exec(String(text || ''))
  return match ? Number(match[1]) : null
}

export function projectsOf(agent) {
  return (agent?.labels || [])
    .filter(label => typeof label === 'string' && label.startsWith('project:'))
    .map(label => label.slice('project:'.length))
    .filter(Boolean)
}

function isBot(agent) {
  return agent?.metadata?.kind === 'bot' || agent?.kind === 'bot' || String(agent?.id || '').startsWith('bot:')
}

/**
 * The recipients a paper agent may not reach on its own say-so, as rows.
 * `contactIds` are the agents that have written to the sender; `delegatorIds`
 * those that delegated it an open task.
 */
export function unownedRecipients({ sender, recipients, contactIds = [], delegatorIds = [] }) {
  const contacts = new Set(contactIds)
  const delegators = new Set(delegatorIds)
  return recipients.filter(agent => {
    if (!agent?.id || agent.id === sender.id) return false
    if (agent.human || isBot(agent)) return false
    if (agent.metadata?.minted_by === sender.id) return false
    if (sender.metadata?.minted_by && sender.metadata.minted_by === agent.id) return false
    if (delegators.has(agent.id)) return false
    if ((agent.labels || []).includes(CHIEF_LABEL)) return false
    if (contacts.has(agent.id)) return false
    return true
  })
}

const nameOf = agent => agent?.friendly_name || agent?.id

export function notMintedRefusal(unowned) {
  const names = unowned.map(nameOf)
  const who = names.length === 1 ? `${names[0]} is Skip's agent` : `${names.join(', ')} are Skip's agents`
  return `⚠ Not sent: ${who}. You didn't mint ${names.length === 1 ? 'it' : 'them'}.\n` +
    `Message ${names.length === 1 ? 'it' : 'them'} only on his instruction: send again with on: chat#<id>,\n` +
    'naming his message that tells you to.'
}

export function instructionLine(eventId) {
  return `on Skip's instruction (chat#${eventId})`
}

/**
 * The verdict for one send. Returns `{ ok: true }` when the rule does not
 * apply or every recipient is allowed, `{ ok: true, instruction }` when his
 * named instruction lets it through, and `{ ok: false, error }` otherwise.
 *
 * `store` needs getAgentsByIds, getLatestContactsTo, getActiveTasksByAgent and
 * getEventById and resolveHumanByToken; `isPaperProject(name)` says whether a
 * project is LaTeX. `owner` is the configured human name or canonical fleet id.
 */
export async function checkMintRule({ sender, recipientIds, text, store, isPaperProject, owner }) {
  if (!sender?.id || sender.human || isBot(sender)) return { ok: true }
  const projects = projectsOf(sender)
  let paper = false
  for (const project of projects) {
    if (await isPaperProject(project)) { paper = true; break }
  }
  if (!paper) return { ok: true }
  const ownerId = (await store.resolveHumanByToken(owner))?.id
  const ids = [...new Set(recipientIds.filter(id => id && id !== ownerId && id !== sender.id))]
  if (!ids.length) return { ok: true }
  const recipients = await store.getAgentsByIds(ids)
  const found = new Set(recipients.map(agent => agent.id))
  // An id with no row is not an agent he owns or anyone minted; nothing to refuse.
  const [contacts, tasks] = await Promise.all([
    store.getLatestContactsTo(sender.id),
    store.getActiveTasksByAgent(sender.id),
  ])
  const unowned = unownedRecipients({
    sender,
    recipients: recipients.filter(agent => found.has(agent.id)),
    contactIds: (contacts || []).map(row => row.agentId),
    delegatorIds: (tasks || []).map(task => task.delegated_by).filter(Boolean),
  })
  if (!unowned.length) return { ok: true }
  const eventId = instructionEventId(text)
  if (eventId == null) return { ok: false, error: notMintedRefusal(unowned) }
  const event = await store.getEventById(eventId)
  if (!event || event.type !== 'chat') return { ok: false, error: `⚠ Not sent: chat#${eventId} is not a chat message.` }
  const from = event.from_id || event.from
  if (!ownerId || from !== ownerId) {
    const [author] = from ? await store.getAgentsByIds([from]) : []
    return { ok: false, error: `⚠ Not sent: chat#${eventId} is from ${nameOf(author) || from || 'nobody'}, not from Skip.` }
  }
  return { ok: true, instruction: eventId }
}

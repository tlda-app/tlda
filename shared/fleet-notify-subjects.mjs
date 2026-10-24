// Names on the JetStream INBOX stream, shared by the server that publishes and
// the MCP that consumes, so the two cannot drift. See
// docs/messaging-broker-plan.md.

export const INBOX_STREAM = 'INBOX'
export const INBOX_CLASSES = Object.freeze(['ctl', 'msg'])

// One subject token per agent id. Ids are `fleet:<hex>` today; anything outside
// the plain set is %-escaped (and so is `%`), which keeps the mapping injective
// and keeps `.`, `*`, `>` and whitespace out of the subject.
export function subjectToken(agentId) {
  const id = String(agentId ?? '')
  if (!id) throw new Error('empty agent id has no inbox subject')
  return id.replace(/[^A-Za-z0-9_:-]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
}

// Control is drained before ordinary mail by the consumer. Urgent covers the
// owner's messages, which the chat handler already marks urgent.
export function inboxClass(priority) {
  return priority === 'urgent' ? 'ctl' : 'msg'
}

export function inboxSubject(agentId, priority) {
  return `inbox.${subjectToken(agentId)}.${inboxClass(priority)}`
}

export function inboxFilter(agentId, cls) {
  if (!INBOX_CLASSES.includes(cls)) throw new Error(`unknown inbox class ${JSON.stringify(cls)}`)
  return `inbox.${subjectToken(agentId)}.${cls}`
}

// Durable names allow only letters, digits, `-` and `_`, so the id is hex.
export function inboxDurable(agentId, cls) {
  if (!INBOX_CLASSES.includes(cls)) throw new Error(`unknown inbox class ${JSON.stringify(cls)}`)
  return `inbox_${cls}_${Buffer.from(String(agentId), 'utf8').toString('hex')}`
}

export function inboxMsgId(eventId, recipient) {
  return `${Number(eventId)}:${recipient}`
}

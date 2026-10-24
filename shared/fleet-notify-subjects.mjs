// Names for agent notifications on the broker, shared by the server that
// publishes them and the MCP that consumes them, so the two cannot drift. See
// docs/messaging-broker-plan.md.
//
// A notification tells an agent it has mail; the mail itself stays in fleet.db
// and is read with inbox(). Two streams:
//
//   NOTIFY      notify.<agent>.msg   ordinary mail. Only the newest notification
//                                    per agent is kept: it carries the unread
//                                    count, so one is as good as forty.
//   NOTIFY_CTL  notify.<agent>.ctl   urgent and owner mail. Every one is kept and
//                                    consumed separately, so a stop is never
//                                    replaced by later mail or queued behind it.

export const NOTIFY_CLASSES = Object.freeze(['ctl', 'msg'])
export const NOTIFY_STREAM = Object.freeze({ msg: 'NOTIFY', ctl: 'NOTIFY_CTL' })

// One subject token per agent id. Ids are `fleet:<hex>` today; anything outside
// the plain set is %-escaped (and so is `%`), which keeps the mapping injective
// and keeps `.`, `*`, `>` and whitespace out of the subject.
export function subjectToken(agentId) {
  const id = String(agentId ?? '')
  if (!id) throw new Error('empty agent id has no notification subject')
  return id.replace(/[^A-Za-z0-9_:-]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
}

export function notifyClass(priority) {
  return priority === 'urgent' ? 'ctl' : 'msg'
}

export function notifySubject(agentId, cls) {
  if (!NOTIFY_CLASSES.includes(cls)) throw new Error(`unknown notification class ${JSON.stringify(cls)}`)
  return `notify.${subjectToken(agentId)}.${cls}`
}

// Durable names allow only letters, digits, `-` and `_`, so the id is hex.
export function notifyDurable(agentId, cls) {
  if (!NOTIFY_CLASSES.includes(cls)) throw new Error(`unknown notification class ${JSON.stringify(cls)}`)
  return `notify_${cls}_${Buffer.from(String(agentId), 'utf8').toString('hex')}`
}

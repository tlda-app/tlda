import { randomUUID } from 'node:crypto'

export function createOperationMailbox(ownerId, kind, meta = {}, options = {}) {
  if (!ownerId) return null
  const now = Date.now()
  return { id: `mailbox:mcp-${kind}-${now.toString(36)}-${randomUUID().slice(0, 8)}`,
    kind, ownerId, startedAt: now, deadlineAt: now + (options.timeoutMs || 5 * 60_000), meta }
}

export function operationMailboxStartedResult(mailbox, { extra = '' } = {}) {
  const label = mailbox?.meta?.label ? ` for ${mailbox.meta.label}` : ''
  return { content: [{ type: 'text', text: `Started ${mailbox.kind}${label}.\nmailbox_id: ${mailbox.id}${extra ? `\n${extra}` : ''}\nCompletion will arrive in fleet chat.` }] }
}

export function operationMailboxCompletion(mailbox, status, detail = {}) {
  if (!mailbox?.ownerId || (status === 'completed' && !detail.message && !detail.url)) return null
  const label = detail.label || mailbox.meta?.label || mailbox.kind
  const text = status === 'completed'
    ? `**${mailbox.kind} mailbox ${mailbox.id} complete**: ${label}\n\n${detail.message || detail.url}`
    : `**${mailbox.kind} mailbox ${mailbox.id} failed**: ${label} — ${detail.error || detail.reason || 'failed'}`
  return { to: mailbox.ownerId, message: text,
    metadata: { type: 'mailbox_complete', mailbox_id: mailbox.id, mailbox_kind: mailbox.kind, status, detail },
    ...(detail.attachments?.length ? { inline_attachments: detail.attachments } : {}) }
}

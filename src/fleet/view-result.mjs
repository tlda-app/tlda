import { normalizePrettyResult } from '../../shared/activity-pretty-result.mjs'

function receiptMailbox(message) {
  if (!/(^|\/|__)view$/.test(message._toolName || '')) return null
  const text = normalizePrettyResult(message._prettyResult)
  if (!text.startsWith('Started document-view')) return null
  return text.match(/^mailbox_id: (\S+)$/m)?.[1] || null
}

// Presentation only: both events have already passed this panel's existing
// subscription and visibility filters. Never fetch, address or mutate mail.
export function projectViewResults(messages) {
  const key = (message, mailbox) => JSON.stringify([message.from, mailbox])
  const completions = new Map()
  const receipts = new Set()
  const receiptCalls = new Set()
  for (const message of messages) {
    const mailbox = receiptMailbox(message)
    if (mailbox) {
      receipts.add(key(message, mailbox))
      if (message._toolCallId) receiptCalls.add(key(message, message._toolCallId))
    }
    const completion = message._viewCompletion
    if (completion && ['completed', 'failed'].includes(completion.status)) {
      const id = key(message, completion.mailboxId)
      if (!completions.has(id)) completions.set(id, message)
    }
  }
  return messages.flatMap(message => {
    if (message._viewCompletion && !['completed', 'failed'].includes(message._viewCompletion.status)) return [message]
    // The harness may also emit a result-less completed marker for the same
    // tool-use. Once its receipt is present, it is not a second view card.
    if (!message._prettyResult && message._toolCallId && receiptCalls.has(key(message, message._toolCallId))) return []
    const mailbox = receiptMailbox(message)
    const id = key(message, mailbox || message._viewCompletion?.mailboxId)
    if (message._viewCompletion && (receipts.has(id) || completions.get(id) !== message)) return []
    const source = mailbox ? completions.get(id) : message._viewCompletion ? message : null
    if (!mailbox && !source) return [message]
    const completion = source?._viewCompletion
    return [{ ...message, _activity: true, _toolName: message._toolName || 'tlda/view',
      _viewMailboxId: mailbox || completion.mailboxId,
      _toolStatus: completion ? completion.status === 'completed' ? 'completed' : 'error' : 'started',
      _prettyResult: completion ? completion.status === 'completed'
        ? completion.detail.message : `View failed: ${completion.detail.error || completion.detail.reason || 'capture failed'}`
        : message._prettyResult,
      _inlineAttachments: source?._inlineAttachments || message._inlineAttachments,
    }]
  })
}

export function activityRenderCacheIdentity(item) {
  const id = item._dbId ?? item._tempId ?? `${item.from}:${item.timestamp}:${item.text || ''}`
  // Resolving a file reference preserves this activity's id, but replaces its
  // text/attachments. The old raw local link must not survive in the cache.
  if (item._isText) return JSON.stringify([id, item._text, item._inlineAttachments])
  // A completed view keeps its originating row id. Its pixels/text, unlike
  // its identity, change when the already-visible mailbox result arrives.
  if (item._viewMailboxId) return JSON.stringify([id, item._viewMailboxId, item._toolStatus,
    item._prettyResult, item._inlineAttachments])
  // A row a later record of the same call was folded into (activity-duplicate.mjs)
  // changes when that record arrives.
  return item._foldedRecords ? JSON.stringify([id, item._foldedRecords, item._toolStatus]) : String(id)
}

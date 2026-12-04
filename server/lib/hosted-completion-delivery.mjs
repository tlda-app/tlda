// trustedOwner comes only from the server's document-completion callback,
// through its internal connection options, never from a chat/RPC payload.
export function hostedCompletionOwner(trustedOwner, { from, to, metadata } = {}) {
  return typeof trustedOwner === 'string' && trustedOwner.startsWith('fleet:')
    && from === trustedOwner && to === trustedOwner
    && metadata?.type === 'mailbox_complete' && metadata.mailbox_kind === 'document-view'
    && typeof metadata.mailbox_id === 'string' && metadata.mailbox_id.length > 0
    && ['completed', 'failed'].includes(metadata.status)
    && metadata.detail?.origin === 'hosted-document-view'
    && typeof metadata.detail.project === 'string' && metadata.detail.project.length > 0
    ? trustedOwner : null
}

export function needsLocalAttachmentCopy({ completionOwner, recipientId, hostedConfigured, daemonRoute }) {
  // The hosted inbox verifies and returns these exact view uploads inline.
  // A daemon-backed recipient still uses its ordinary local-copy path.
  return !(completionOwner === recipientId && hostedConfigured && !daemonRoute)
}

// Local MCP operation mailboxes (view, screenshot) post solo owner→owner
// `mailbox_complete` messages over the agent's authenticated WS connection.
// Admitting `selfCompletionOwner` here lets `resolveSubscriptionDeliveries`
// evaluate the owner's real direct subscription policy so both `completed` and
// `failed` results notify/wake the caller without conferring hosted inline-
// image trust (which still requires `hostedCompletionOwner`).
export function ownMailboxCompletionOwner({ from, recipients, metadata } = {}) {
  return typeof from === 'string' && from.startsWith('fleet:')
    && Array.isArray(recipients) && recipients.length === 1 && recipients[0] === from
    && metadata?.type === 'mailbox_complete'
    && typeof metadata.mailbox_id === 'string' && metadata.mailbox_id.length > 0
    && ['completed', 'failed'].includes(metadata.status)
    ? from : null
}

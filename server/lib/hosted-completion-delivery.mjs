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

// The ref a server writes for a reader whose own session fetches a file
// attachment (readerFetchAttachment), or for an observer that is shown the
// upload instead. Pure, so the decision is testable without a server.
//
//   route: what agentRouteOrError answered for the reader ({ daemonless } when
//          its machine runs no daemon).
//   readerFetchOnly: the reader was not addressed (a subscription or tap
//          reader, or one opening a message it can read). It gets a fetch ref
//          only while daemonless; with a daemon it is shown the upload and
//          nothing is copied to its machine.
//
// Returns the record to write, or null when neither case applies and the
// caller goes on to its ordinary (daemon) path.
export function readerFetchRefRecord({ route, readerFetchOnly = false, attachment, eventId, sourceAgent, now = new Date().toISOString() }) {
  const base = {
    kind: 'attachment',
    state: 'skipped',
    status: 'skipped',
    title: attachment.name || null,
    contentType: attachment.mimeType || null,
    hash: attachment.sha256 || null,
    sourceAgent: sourceAgent || 'unknown',
    provenance: { eventId, attachmentId: String(attachment.id), url: attachment.url || null },
    updated_at: now,
  }
  if (readerFetchOnly && !route?.daemonless) {
    return { ...base, reason: 'an observer with a daemon is shown the upload; nothing is copied to its machine' }
  }
  if (route?.daemonless) {
    return {
      ...base,
      reason: `${route.daemonless} runs no daemon; the recipient's own session fetches and verifies the file when it reads its inbox`,
      reader_fetch: true,
    }
  }
  return null
}

import { createHash } from 'node:crypto'

// Compare authored input before document versions, upload URLs, resolved body
// attachments or other automatic context are fetched. Selected file-body text
// is authored content; a changed file selection must still conflict.
export function authoredChatRequestHash(args, selectedBody) {
  const authored = {
    type: args.amend_id != null ? 'amend' : 'chat',
    to: args.amend_id != null ? null : args.to ?? null,
    amend_id: args.amend_id ?? null,
    reply_to: args.reply_to ?? null,
    max_recipients: args.max_recipients ?? 5,
    outline: args.outline === true,
    message: args.message ?? null,
    file: args.file ?? null,
    selector: args.selector ?? null,
    selectedBody,
  }
  return createHash('sha256').update(JSON.stringify(authored)).digest('hex')
}

export function retainedChatRetryParams(params, retained) {
  if (!params.metadata?.client_request_key || !retained) return params
  if (retained.metadata?.client_request_key !== params.metadata.client_request_key || retained.metadata?.client_request_hash !== params.metadata.client_request_hash) {
    throw Object.assign(new Error('request_id was already used with different authored arguments'), { code: 'request-id-conflict' })
  }
  // Reuse the existing durable outbox's originally captured context and uploads.
  return retained
}

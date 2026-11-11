import { eventBodyMarkdown } from './thread-markdown.mjs'

// Search is bounded. Split full windows instead of advancing past a timestamp:
// several messages can share it, and a timestamp cursor would lose those rows.
export async function readChatRange(search, { filter, since, until, project }) {
  const start = Date.parse(since), end = Date.parse(until)
  if (!filter.trim()) throw new Error('Choose a conversation')
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error('Choose a start before the end')
  const rows = new Map()
  async function read(lo, hi) {
    const page = await search('', 500, {
      // The filter's bounds are [start,end); the history timestamp carrier
      // uses (since,before]. Widen that carrier by one millisecond and let
      // the canonical message filter keep the exact requested interval.
      filterExpression: `(${filter}) & since:${new Date(lo).toISOString()} & before:${new Date(hi).toISOString()}`,
      since: new Date(lo - 1).toISOString(), before: new Date(hi).toISOString(),
      eventTypes: ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity'],
      excludeToolActivity: true, eventOnly: true, historyOnly: true, currentProject: project, throwOnError: true,
    })
    if (page.length >= 500) {
      if (hi - lo <= 1) throw new Error('Too many messages at the same instant to export this range completely')
      const mid = lo + Math.floor((hi - lo) / 2)
      await read(lo, mid)
      await read(mid, hi)
    } else for (const row of page) rows.set(row.id, row)
  }
  await read(start, end)
  return [...rows.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || Number(a.id) - Number(b.id))
}

export function chatTranscriptMarkdown(events) {
  return '# Chat transcript\n\n' + events.map(event => {
    const from = event.fromName || event.from_name || event.from || event.from_id || '?'
    const to = event.toNames?.join(', ') || (event.recipients || []).join(', ') || event.to || event.to_id || ''
    const amendment = event.type === 'amend' ? ' · amendment' : ''
    let body = eventBodyMarkdown(event)
    const attachments = event.metadata?.inline_attachments || []
    body = body.replace(/!\[([^\]]*)\]\((?:image#(\d+)|\{\{att:(\d+)\}\})\)/g, (token, alt, imageIndex, index) => {
      const attachment = attachments[Number(imageIndex ?? index)]
      return attachment?.url ? `![${alt}](<${attachment.url}>)` : token
    })
    body = body.replace(/\{\{att:(\d+)\}\}/g, (token, index) => {
      const attachment = attachments[Number(index)]
      return attachment?.url ? `[${String(attachment.name || attachment.path || 'Attachment').replace(/[\[\]]/g, '')}](<${attachment.url}>)` : token
    })
    for (const attachment of event.metadata?.attachments || []) {
      if (attachment.url) body += `\n\n[${String(attachment.name || 'Attachment').replace(/[\[\]]/g, '')}](<${attachment.url}>)`
    }
    return `## ${new Date(event.timestamp).toLocaleString()} · ${from}${to ? ` → ${to}` : ''}${amendment}\n\n${body}\n`
  }).join('\n')
}

// Task-only continuation and text budgeting. The event store remains authoritative.
export function normalizeTaskThreadCursor(cursor) {
  if (cursor === undefined) return null
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)
    || Object.keys(cursor).some(key => !['timestamp', 'id'].includes(key))
    || typeof cursor.timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(cursor.timestamp) || !Number.isFinite(Date.parse(cursor.timestamp))
    || !Number.isSafeInteger(cursor.id) || cursor.id < 1) {
    throw new Error('Task cursor requires an absolute timestamp and a positive integer event id.')
  }
  return { timestamp: new Date(cursor.timestamp).toISOString(), id: cursor.id }
}

const bytes = text => Buffer.byteLength(text, 'utf8')
const separator = '\n\n---\n\n'

function utf8Prefix(text, limit) {
  const encoded = Buffer.from(text, 'utf8')
  let end = Math.max(0, Math.min(limit, encoded.length))
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--
  return encoded.subarray(0, end).toString('utf8')
}

export function formatTaskThreadPage({ task, args, rows, overflow = false, env, since, until,
  emptyMessage = 'No messages found for the given criteria.', imageNote = '', budget = 25000 }) {
  const options = { task_id: task.id, env }
  for (const key of ['types', 'page_size', 'limit', 'project', 'hydrate', 'include_delegations']) {
    if (args[key] !== undefined) options[key] = args[key]
  }
  // Pin relative bounds to this read's window instead of moving it at every page.
  if (since) options.since = since
  if (until) options.until = until
  const continuation = row => `thread(${JSON.stringify({ ...options, cursor: { timestamp: row.timestamp, id: row.id } })})`
  const top = `# Task ${task.id}\n\n`
  const eventsHeading = '## Recorded task events\n\nBounds: since inclusive; until exclusive. The cursor advances after (timestamp, id).\n'
    + 'Scope handshake confirms receiver support, not row-level proof; recorded task_id selects the rows.\n\n'
  let heading = top
  if (!args.cursor) {
    // A brief longer than one page pages by byte offset, like the events after
    // it; the events start on the page where the brief ends.
    const brief = Buffer.from(task.message || task.description || '(No stored brief.)', 'utf8')
    const from = args.brief_offset ?? 0
    if (from > brief.length || (from < brief.length && (brief[from] & 0xc0) === 0x80)) {
      throw new Error(`brief_offset ${from} is not a character boundary of this task's ${brief.length}-byte brief; pass the offset a thread page gave.`)
    }
    const rest = brief.subarray(from).toString('utf8')
    const title = from ? `## Current brief, from byte ${from} of ${brief.length}\n\n` : '## Current brief\n\n'
    const whole = from && !rest ? '' : `${title}${rest}\n\n`
    // Room left for at least the first event once the brief is shown.
    const eventRoom = 4000
    if (bytes(top + whole + eventsHeading) + eventRoom > budget) {
      const footer = end => `\n\n[Current brief: bytes ${from}–${end} of ${brief.length} shown.] `
        + `Continue with \`thread(${JSON.stringify({ ...options, brief_offset: end })})\`; the task's recorded events follow the end of the brief.`
      const room = budget - bytes(top + title + footer(brief.length))
      const chunk = utf8Prefix(rest, room)
      return top + title + chunk + footer(from + bytes(chunk))
    }
    heading += whole
  }
  heading += eventsHeading
  const compose = (shown, more) => heading
    + (shown.length ? `Showing ${shown.length} recorded event(s).\n\n${shown.map(row => row.text).join(separator)}` : emptyMessage)
    + (more ? `\n\n⚠️ More messages exist after this page. Continue with \`${continuation(shown.at(-1))}\`` : '')
    + imageNote
  if (bytes(compose([], false)) > budget) throw new Error('Task thread heading exceeds its text output budget.')
  const shown = []
  for (const [index, row] of rows.entries()) {
    const more = overflow || index + 1 < rows.length
    if (bytes(compose([...shown, row], more)) <= budget) {
      shown.push(row)
      continue
    }
    if (!shown.length) {
      // An oversized first event must still be reachable and allow progress.
      const recovery = `\n\n[Event truncated by the text output budget. Full event: thread(${JSON.stringify({ message_id: row.id, env })}).]`
      const remaining = budget - bytes(compose([{ ...row, text: recovery }], more))
      if (remaining < 0) throw new Error('Task continuation exceeds its text output budget.')
      shown.push({ ...row, text: utf8Prefix(row.text, remaining) + recovery })
    }
    break
  }
  return compose(shown, overflow || shown.length < rows.length)
}

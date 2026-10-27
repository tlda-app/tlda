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

function briefRecovery(taskId, env) {
  // A literal client invocation of the existing record operation, using the
  // same configured environment/credential route as the MCP. No secret is
  // interpolated into this command, its arguments or its URL.
  const command = [
    "node --input-type=module <<'TLDA_BRIEF'",
    "import WebSocket from 'ws';",
    "import { getFleetServerUrl, getRwToken } from './shared/config.mjs';",
    'const credential = process.env.TLDA_TOKEN_AGENT || process.env.TLDA_TOKEN_RW || getRwToken();',
    `const ws = new WebSocket(getFleetServerUrl(${JSON.stringify(env)}).replace(/^http/, 'ws') + '/ws/fleet', { headers: credential ? { Authorization: 'Bearer ' + credential } : {} });`,
    "const timer = setTimeout(() => { console.error('task-by-id did not reply within 15 seconds'); ws.terminate(); process.exitCode = 1; }, 15000);",
    "ws.on('error', error => { clearTimeout(timer); console.error(error.message); process.exitCode = 1; });",
    `ws.on('open', () => ws.send(JSON.stringify({ type: 'task-by-id', id: 'full-brief', task_id: ${JSON.stringify(taskId)} })));`,
    "ws.on('message', raw => { const reply = JSON.parse(String(raw)); if (reply.id !== 'full-brief') return; clearTimeout(timer); ws.close(); if (reply.error || !reply.result?.task) { console.error(reply.error || 'Task not found'); process.exitCode = 1; } else process.stdout.write(reply.result.task.message || reply.result.task.description || ''); });",
    'TLDA_BRIEF',
  ].join('\n')
  return `Full stored brief: run from the canonical tlda checkout (configured bearer is sent only in a request header):\n\n\`\`\`sh\n${command}\n\`\`\``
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
  let heading = `# Task ${task.id}\n\n`
  if (!args.cursor) {
    const brief = task.message || task.description || '(No stored brief.)'
    const excerpt = utf8Prefix(brief, 8000)
    heading += `## Current brief\n\n${excerpt}`
    if (bytes(excerpt) < bytes(brief)) {
      // This existing operation reads the exact task, including closed tasks;
      // inbox() alone would only recover briefs belonging to its current reader.
      heading += `\n\n[Current brief truncated: ${bytes(excerpt)} of ${bytes(brief)} UTF-8 bytes shown.]\n\n${briefRecovery(task.id, env)}`
    }
    heading += '\n\n'
  }
  heading += '## Recorded task events\n\nBounds: since inclusive; until exclusive. The cursor advances after (timestamp, id).\n'
    + 'Scope handshake confirms receiver support, not row-level proof; recorded task_id selects the rows.\n\n'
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

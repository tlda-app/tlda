// Work a Claude Code session is waiting on, read from its own transcript.
//
// A session that started a background job (a `run_in_background` shell, a
// Monitor, a background agent) or scheduled a wakeup closes its turn and sits
// at an idle prompt while it waits, so the pane and the closed turn read as
// idle. It is not idle: the job is its work, and hibernating the session kills
// the job with it. Every observed case of agents' sessions ending on their own
// on 2026-11-29 was this.
//
// Claude Code records what is needed, as structured fields:
//   - a background start: a tool result whose `toolUseResult.backgroundTaskId`
//     (shell) or `toolUseResult.taskId` (Monitor, agent) names the task;
//   - its end: a queued `<task-notification>` naming that `<task-id>` with a
//     terminal `<status>` (completed, failed, killed, stopped, …). A Monitor's
//     events are notifications without a terminal status, and do not end it;
//   - a wakeup: a tool result whose `toolUseResult.scheduledFor` is the epoch
//     ms it fires at.
//
// Bounded: a task that never reports cannot hold a seat forever. One started
// more than `capMs` ago is reported as past the cap and does not count.

const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'timeout', 'timed_out', 'expired', 'error'])
export const BACKGROUND_TASK_CAP_MS = 2 * 60 * 60_000

function text(record) {
  if (typeof record.content === 'string') return record.content
  const content = record.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(block => (typeof block?.text === 'string' ? block.text : typeof block?.content === 'string' ? block.content : '')).join('\n')
  return typeof record.attachment?.prompt === 'string' ? record.attachment.prompt : ''
}

/**
 * From transcript records in order: the background tasks still open (started
 * within `capMs`, not ended since), those open past the cap, and the latest
 * wakeup if it is still due.
 */
export function pendingHarnessWork(records, nowMs, capMs = BACKGROUND_TASK_CAP_MS) {
  const open = new Map()
  let wakeupDueAtMs = null
  for (const record of records) {
    if (!record || typeof record !== 'object' || record.isSidechain === true) continue
    const at = Date.parse(record.timestamp || '')
    const result = record.toolUseResult
    if (record.type === 'user' && result && typeof result === 'object') {
      const id = typeof result.backgroundTaskId === 'string' ? result.backgroundTaskId
        : typeof result.taskId === 'string' ? result.taskId : null
      if (id) open.set(id, { id, startedAtMs: Number.isFinite(at) ? at : null })
      if (Number.isFinite(result.scheduledFor)) wakeupDueAtMs = result.scheduledFor
    }
    const body = text(record)
    if (!body.includes('<task-notification>')) continue
    for (const note of body.split('</task-notification>')) {
      const id = note.match(/<task-id>([^<]+)<\/task-id>/)?.[1]
      const status = note.match(/<status>([^<]+)<\/status>/)?.[1]?.trim().toLowerCase()
      if (id && status && TERMINAL.has(status)) open.delete(id)
    }
  }
  const openTasks = []
  const pastCap = []
  for (const task of open.values()) {
    if (task.startedAtMs != null && nowMs - task.startedAtMs > capMs) pastCap.push(task)
    else openTasks.push(task)
  }
  return { openTasks, pastCap, wakeupDueAtMs: wakeupDueAtMs != null && wakeupDueAtMs > nowMs ? wakeupDueAtMs : null }
}

/**
 * Parse the tail of a JSONL transcript that covers at least the last `capMs`:
 * read backwards in growing chunks until the first complete record is older
 * than the window, or the file's start is reached.
 */
export function readTranscriptWindow(fs, path, nowMs, capMs = BACKGROUND_TASK_CAP_MS, { firstChunk = 4 << 20 } = {}) {
  const size = fs.statSync(path).size
  let chunk = Math.min(firstChunk, size)
  for (;;) {
    const start = size - chunk
    const buf = Buffer.alloc(chunk)
    const fd = fs.openSync(path, 'r')
    try { fs.readSync(fd, buf, 0, chunk, start) } finally { fs.closeSync(fd) }
    const lines = buf.toString('utf8').split('\n')
    if (start > 0) lines.shift() // the first line may be cut
    const records = []
    for (const line of lines) {
      if (!line.trim()) continue
      try { records.push(JSON.parse(line)) } catch { /* a cut or foreign line carries no task */ }
    }
    const firstAt = records.map(r => Date.parse(r.timestamp || '')).find(Number.isFinite)
    if (start === 0 || (Number.isFinite(firstAt) && nowMs - firstAt > capMs)) return records
    chunk = Math.min(size, chunk * 2)
  }
}

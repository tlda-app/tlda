// One tool call, one row.
//
// Skip, 2026-11-10 (chat#10307688): every call in prec-scribe's card was listed
// twice, and one run split into two groups repeating the same calls. A tool
// call is recorded when it starts and again when its result lands, with one
// call id. Calls interleave (report starts, Skill starts, report completes), so
// the two records of one call are not adjacent, and the renderer, which merged
// only adjacent pairs, drew both. When a non-activity line (the task-closed line
// a report produces) landed between a start and its completion, the completion
// opened a second group. Here each later record of a call is folded into the
// first, wherever it lands, before rows are grouped.
export function foldToolCompletions(messages) {
  const hosts = new Map()
  const out = []
  for (const m of messages) {
    const id = m?._activity ? m._toolCallId : null
    if (!id) { out.push(m); continue }
    const key = `${m.from || ''}\u0000${id}`
    const host = hosts.get(key)
    if (!host) {
      const copy = { ...m }
      hosts.set(key, copy)
      out.push(copy)
      continue
    }
    if (m._toolStatus === 'completed' || m._toolStatus === 'error') {
      host._toolStatus = m._toolStatus
      if (m._toolDuration != null) host._toolDuration = m._toolDuration
    }
    if (m._prettyResult && !host._prettyResult) host._prettyResult = m._prettyResult
    if (m._toolResult) host._toolResult = m._toolResult
    if (m._inlineAttachments && !host._inlineAttachments) host._inlineAttachments = m._inlineAttachments
    host._foldedRecords = [...(host._foldedRecords || []), m._dbId ?? m._tempId ?? m.timestamp]
  }
  return out
}

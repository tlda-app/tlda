import { skillReadRanges } from '../shared/partial-skill-reads.mjs'
import { boundActivityPayload } from '../shared/activity-payload-bounds.mjs'

export function activityEventMessage(agentId, evt) {
  const daemonSentAtMs = Date.now()
  const daemonReceivedAtMs = evt.daemonReceivedAtMs == null || evt.daemonReceivedAtMs === ''
    ? null
    : Number(evt.daemonReceivedAtMs)
  const finiteDaemonReceivedAtMs = Number.isFinite(daemonReceivedAtMs) ? daemonReceivedAtMs : null
  // Bounded here as the server bounds them before storing
  // (shared/activity-payload-bounds.mjs boundActivityMetadata), so a card sent
  // is the card stored, and a Write of a large file does not carry the whole
  // file to a broker that would refuse it. skill_reads is read from the full
  // input first.
  return {
    type: 'activity-event',
    agent_id: agentId,
    tool: evt.tool,
    arg: boundActivityPayload(evt.arg || ''),
    input: evt.input == null ? null : boundActivityPayload(evt.input),
    ...(!evt.historical ? { skill_reads: skillReadRanges(evt.tool, evt.input || {}, { cwd: evt.input?.workdir || evt.input?.cwd }) } : {}),
    ts: evt.ts,
    daemon_received_at: evt.daemonReceivedAt || (finiteDaemonReceivedAtMs != null ? new Date(finiteDaemonReceivedAtMs).toISOString() : null),
    daemon_received_at_ms: finiteDaemonReceivedAtMs,
    daemon_sent_at: new Date(daemonSentAtMs).toISOString(),
    daemon_sent_at_ms: daemonSentAtMs,
    ...(evt.usage ? { usage: evt.usage } : {}),
    ...(evt.prettyResult ? { prettyResult: boundActivityPayload(evt.prettyResult) } : {}),
    // What the call did, per shared/activity-result.mjs: error, outcome line,
    // edit diffs, read range. Small, and drawn on every card.
    ...(evt.result ? { result: evt.result && typeof evt.result === 'object' ? boundActivityPayload(evt.result, { arrayLimit: 20 }) : evt.result } : {}),
    ...(evt.origTool ? { origTool: evt.origTool } : {}),
    ...(evt.status ? { status: evt.status } : {}),
    ...(evt.duration ? { duration: evt.duration } : {}),
    ...(evt.correlationId || evt.id ? { correlationId: evt.correlationId || evt.id } : {}),
    ...(evt.project ? { project: evt.project } : {}),
    ...(evt.sourceFile ? { sourceFile: evt.sourceFile } : {}),
    ...(evt.operationId ? { operation_id: evt.operationId } : {}),
    ...(evt.historical ? { historical: true } : {}),
  }
}

// A card still too large for the broker after those bounds (many large fields
// at once) goes without its input rather than not at all. The transport
// refuses the record with this code and logs the refusal; thrown on from here
// it would stop the transcript tail behind it and replay at every restart.
export function sendActivityEvents(agentId, evts, sendMsg) {
  for (const evt of evts) {
    const message = activityEventMessage(agentId, evt)
    let sent
    try {
      sent = sendMsg(message)
    } catch (e) {
      if (e?.code !== 'broker-record-too-large') throw e
      sent = sendMsg({ ...message, input: null, prettyResult: undefined })
    }
    if (!sent) return false
  }
  return true
}

// The text a parent agent receives at turn start when one of its native
// children has a pending tlda inbox message, delivered by the hook endpoint
// (/api/fleet/agent-hook, server/lib/agent-hook.mjs). The wording is the one
// the earlier per-hook node script printed.
export function nativeSubagentObligationsText(notifications = []) {
  if (!notifications.length) return ''
  const lines = notifications.map(item => {
    const sender = item.sender_name || item.sender_agent_id || 'unknown sender'
    return `- Native child ${item.child_name} (${item.child_agent_id}) has a pending tlda inbox message from ${sender} (event ${item.event_id}). Use the native SendMessage tool to tell existing agent id ${item.native_agent_id}: Call tlda inbox() now and act on every message it returns.`
  })
  return `Pending native-subagent delivery obligations:\n${lines.join('\n')}\n`
}

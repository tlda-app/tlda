// What a settled wake did, said the same way by the lifecycle reply
// (mcp-server/fleet-tools.mjs) and fleet:tlda's late message
// (server/lib/wake-completion.mjs). A wake starts the process and carries no
// mail: the agent's MCP announces its unread mail when its harness can hear it
// (docs/notifications-and-liveness.md) -- for Claude once Claude has listed the
// tools, for the others at the harness's first request or after 60s
// (mcp-server/fleet-tools.mjs armOrFlushUnread). Neither the announcement nor
// its acknowledgment proves the agent took a turn; a message's read state does.
function whenAnnounced(harness) {
  if (harness === 'claude') return 'once Claude has listed the tools'
  if (harness) return `at ${harness}'s first request to it, or after 60s`
  return 'when its harness can hear it'
}

export function wakeStartedLine(label, result = {}) {
  return result.alreadyAlive
    ? `${label} was already running; nothing was started.`
    : `process started. ${label}'s MCP announces its unread mail ${whenAnnounced(result.harness)}; this does not confirm that ${label} takes a turn (a message shows read once ${label} has fetched it).`
}

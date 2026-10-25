// What a settled wake did, said the same way by the lifecycle reply
// (mcp-server/fleet-tools.mjs) and fleet:tlda's late message
// (server/lib/wake-completion.mjs). A wake starts the process and carries no
// mail: the agent's MCP announces its unread mail once Claude has listed the
// tools (docs/notifications-and-liveness.md). Neither the announcement nor its
// acknowledgment proves the agent took a turn; a message's read state does.
export function wakeStartedLine(label, result = {}) {
  return result.alreadyAlive
    ? `${label} was already running; nothing was started.`
    : `process started. ${label}'s MCP announces its unread mail on its channel once Claude has listed the tools; this does not confirm that ${label} takes a turn (a message shows read once ${label} has fetched it).`
}

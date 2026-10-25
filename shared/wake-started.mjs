// What a settled wake did, said the same way by the lifecycle reply
// (mcp-server/fleet-tools.mjs) and fleet:tlda's late message
// (server/lib/wake-completion.mjs). A wake starts the process and carries no
// mail: the agent's MCP tells it about its unread mail once Claude has listed
// the tools, and each message's own delivery state says when it was heard
// (docs/notifications-and-liveness.md).
export function wakeStartedLine(label, result = {}) {
  return result.alreadyAlive
    ? `${label} was already running; nothing was started.`
    : `process started. ${label} hears about its unread mail through its channel; each message shows \`delivered\` once it has.`
}

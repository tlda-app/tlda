function errorSummary(error) {
  if (!error) return null
  return {
    message: error.message || String(error),
    name: error.name || null,
    code: error.code || null,
    stack: error.stack || null,
  }
}

export function daemonEventFailureIncident(msg, operation, error) {
  const type = msg?.type || 'unknown'
  const agentId = msg?.agent_id || msg?.agentId || null
  const operationId = msg?.operation_id || null
  return {
    severity: 'warning',
    component: 'daemon-events',
    operation,
    actors: {
      agentId,
      machineId: msg?.machine_id || null,
      envName: msg?.env_name || null,
      operationId,
    },
    impact: operation === 'activity-file-upload'
      ? 'The activity text was stored, but its file attachment was not produced. This handled upload failure does not trigger a retry.'
      : `Daemon ${type} delivery failed while storing ${operation}. The broker redelivers it to the server with backoff, then gives up on it (it stays in the UP stream).`,
    evidence: {
      type,
      operationId,
      agentId,
      timestamp: msg?.ts || null,
      tool: msg?.tool || null,
      textBytes: typeof msg?.text === 'string' ? msg.text.length : null,
    },
    error: errorSummary(error),
  }
}

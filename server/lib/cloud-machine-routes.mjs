// Which routes and seats belong to a Claude cloud machine. Cloud machines are
// server configuration (server.yaml cloudMachines); a route on one names a
// daemon that does not exist, because the session runs in Anthropic's cloud
// and nothing ever says hello on that key.
export function createCloudMachineRoutes(cloudMachines = () => ({})) {
  const machines = () => cloudMachines() || {}

  function isCloudMachineKey(daemonKey) {
    return Object.hasOwn(machines(), String(daemonKey).split(':')[0])
  }

  function isCloudSeat(agent) {
    return !!agent?.metadata?.cloud_session_id && Object.hasOwn(machines(), agent.metadata.cloud_machine)
  }

  // A durable send to a cloud machine waited for that daemon forever, so a
  // kill of a cloud agent was "queued, completion unconfirmed" and never
  // happened (codex-test-run, 2026-11-11). It is refused at once, with the
  // reason, and not as a transient error.
  function refuseCloudMachineRpc(machineId, operation) {
    if (!machineId || !isCloudMachineKey(machineId)) return
    throw new Error(`${machineId} is a cloud machine and runs no daemon, so ${operation} has nothing to run it`)
  }

  return { isCloudMachineKey, isCloudSeat, refuseCloudMachineRpc }
}

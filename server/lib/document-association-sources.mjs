export async function readSharedDocumentThroughOwner({ fleetStore, sendDaemonEphemeral, document }) {
  const agentId = String(document?.authorId || '')
  const filePath = String(document?.path || '')
  const route = agentId && fleetStore ? await fleetStore.getAgentDaemonRoute(agentId) : null
  if (!route) {
    const error = new Error(`shared document ${document?.id || filePath} has no owning daemon route`)
    error.code = 'NO_ROUTE'
    throw error
  }
  return sendDaemonEphemeral(route.daemon_key, 'read-document-text', {
    agent_id: agentId,
    path: filePath,
  })
}

// A person has no daemon of their own, so a path in a person's message is read
// on the machine the message was sent from (the `machine` the server stamped on
// its context from the sender's tailnet address), and failing that on the
// machine that person's agents are minted on. Each machine tried is reported.
export async function readHumanMessagePath({ fleetStore, sendDaemonEphemeral, daemonConnections, resolveSpawnMachine, sender, machine, path: filePath }) {
  const tried = []
  const fromHeader = machine ? daemonKeysForMachine(daemonConnections, machine) : []
  if (machine && !fromHeader.length) tried.push(`${machine} (sent from): no connected daemon`)
  let fallback = null
  try {
    const route = await resolveSpawnMachine({ caller: sender, fresh: true, fleetStore, daemonConnections })
    fallback = `${route.machine_id}:${route.env_name}`
  } catch (error) {
    tried.push(`${sender.id}'s mint machine: ${error.message}`)
  }
  const keys = [...fromHeader.map(key => ({ key, role: 'sent from' })), ...(fallback ? [{ key: fallback, role: `${sender.id}'s mint machine` }] : [])]
  const seen = new Set()
  for (const { key, role } of keys) {
    if (seen.has(key)) continue
    seen.add(key)
    try {
      return await sendDaemonEphemeral(key, 'read-document-text', { path: filePath })
    } catch (error) {
      tried.push(`${key} (${role}): ${error.message}`)
    }
  }
  const error = new Error(`not read on any machine tried — ${tried.join('; ')}`)
  error.code = 'NO_ROUTE'
  throw error
}

// The stamped machine is the tailnet device name, the first DNS label Tailscale
// derives from the hostname. A daemon reports its machine id and its hostname at
// hello, so either one names it.
function daemonKeysForMachine(daemonConnections, machine) {
  const want = tailnetLabel(machine)
  return [...(daemonConnections?.entries?.() || [])]
    .filter(([, ws]) => tailnetLabel(ws?._machineId) === want || tailnetLabel(ws?._hostname) === want)
    .map(([key]) => key)
    .sort()
}

function tailnetLabel(name) {
  return String(name || '').split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-')
}

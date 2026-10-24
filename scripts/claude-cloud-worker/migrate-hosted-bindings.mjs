#!/usr/bin/env node
// One-time migration of Claude cloud workers from hostedEvents bindings to the
// ordinary join (docs/claude-cloud-workers.md). For each Claude binding whose
// account context matches a cloudMachines entry, it records the binding's
// session and that machine on the binding's existing agent row, so the session
// rejoins under the identity it already has. Then remove those bindings from
// server.yaml.
//
// Run with the deployment's TLDA_CONFIG_DIR/TLDA_ENV/TLDA_FLEET_DB, as the
// server is run. Prints the plan and changes nothing without --apply.
//
//   node scripts/claude-cloud-worker/migrate-hosted-bindings.mjs [--apply]
import { pathToFileURL } from 'node:url'
import { canonicalCloudSession, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

export async function migrateHostedBindings({ serverConfig, fleetStore, apply = false, log = console.log }) {
  const machines = serverConfig.cloudMachines || {}
  const bindings = (serverConfig.hostedEvents?.bindings || []).filter(binding => binding.claudeCloud)
  const rows = []
  for (const binding of bindings) {
    const machine = Object.keys(machines).filter(name => machines[name].accountContext === binding.claudeCloud.accountContext)
    const agent = await fleetStore.getAgent(binding.recipientId)
    const session = isCloudSessionId(binding.hostedThreadId) ? canonicalCloudSession(binding.hostedThreadId) : null
    const recorded = session ? (await fleetStore.getAgentsByCloudSession(session)).filter(row => row.id !== binding.recipientId) : []
    const problem = machine.length !== 1 ? `${machine.length} cloudMachines entries use account context ${binding.claudeCloud.accountContext}`
      : !agent ? 'no agent row' : agent.dead ? 'agent is dead'
        : !session ? `hostedThreadId ${JSON.stringify(binding.hostedThreadId)} is not a cloud session id`
          : recorded.length ? `session already recorded on ${recorded.map(row => row.id).join(', ')}` : null
    rows.push({ recipientId: binding.recipientId, session, machine: machine[0] || null, problem })
    log(`${binding.recipientId} ${session || binding.hostedThreadId}: ${problem ? `SKIP (${problem})` : `${apply ? 'recorded' : 'would record'} cloud_session_id=${session} cloud_machine=${machine[0]}`}`)
    if (apply && !problem) await fleetStore.updateAgentMeta(binding.recipientId, { cloud_session_id: session, cloud_machine: machine[0] })
  }
  if (!bindings.length) log('No Claude hostedEvents bindings to migrate.')
  else log(apply ? 'Done. Remove the recorded bindings from server.yaml hostedEvents.bindings and set TLDA_CLOUD_MACHINE in their cloud environment.' : 'Dry run: nothing changed. Re-run with --apply.')
  return rows
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const extra = process.argv.slice(2).filter(arg => arg !== '--apply')
  if (extra.length) { console.error(`Usage: migrate-hosted-bindings.mjs [--apply]; unknown ${extra.join(' ')}`); process.exit(1) }
  const { loadServerConfig } = await import('../../shared/config.mjs')
  const { FleetStore } = await import('../../server/lib/fleet-store.mjs')
  const fleetStore = new FleetStore(process.env.TLDA_FLEET_DB, { taskDoc: false })
  try {
    const rows = await migrateHostedBindings({ serverConfig: loadServerConfig(), fleetStore, apply: process.argv.includes('--apply') })
    process.exitCode = rows.some(row => row.problem) ? 1 : 0
  } finally { fleetStore.close() }
}

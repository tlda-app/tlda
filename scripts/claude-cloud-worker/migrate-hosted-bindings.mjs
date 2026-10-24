#!/usr/bin/env node
// One-time migration of Claude cloud workers from hostedEvents bindings to the
// ordinary join (docs/claude-cloud-workers.md). For each Claude binding whose
// account context matches a cloudMachines entry, it records the binding's
// session and that machine on the binding's existing agent row, so the session
// rejoins under the identity it already has. Then remove those bindings from
// server.yaml.
//
// Run with the deployment's TLDA_CONFIG_DIR and TLDA_ENV, and TLDA_FLEET_DB
// naming the server's existing fleet database. Without --apply it opens that
// database read-only, prints the plan and changes nothing.
//
//   TLDA_FLEET_DB=/path/to/fleet.db node scripts/claude-cloud-worker/migrate-hosted-bindings.mjs [--revert] [--apply]
import { existsSync } from 'node:fs'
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
    const held = { session: agent?.metadata?.cloud_session_id ?? null, machine: agent?.metadata?.cloud_machine ?? null }
    const problem = machine.length !== 1 ? `${machine.length} cloudMachines entries use account context ${binding.claudeCloud.accountContext}`
      : !agent ? 'no agent row' : agent.dead ? 'agent is dead'
        : !session ? `hostedThreadId ${JSON.stringify(binding.hostedThreadId)} is not a cloud session id`
          : recorded.length ? `session already recorded on ${recorded.map(row => row.id).join(', ')}`
            : (held.session !== null && held.session !== session) || (held.machine !== null && held.machine !== machine[0]) ? `row already records cloud_session_id=${held.session} cloud_machine=${held.machine}`
              : null
    const done = !problem && held.session === session && held.machine === machine[0]
    let outcome = problem ? `SKIP (${problem})` : done ? 'already recorded' : apply ? null : `would record cloud_session_id=${session} cloud_machine=${machine[0]}`
    let failure = problem
    if (!outcome) {
      try {
        await fleetStore.updateAgentMeta(binding.recipientId, { cloud_session_id: session, cloud_machine: machine[0] })
        outcome = `recorded cloud_session_id=${session} cloud_machine=${machine[0]}`
      } catch (error) { failure = `write failed: ${error.message}`; outcome = `FAILED (${failure})` }
    }
    rows.push({ recipientId: binding.recipientId, session, machine: machine[0] || null, problem: failure })
    log(`${binding.recipientId} ${session || binding.hostedThreadId}: ${outcome}`)
  }
  if (!bindings.length) log('No Claude hostedEvents bindings to migrate.')
  else log(apply ? 'Done. Remove the recorded bindings from server.yaml hostedEvents.bindings and set TLDA_CLOUD_MACHINE in their cloud environment.' : 'Dry run: nothing changed. Re-run with --apply.')
  return rows
}

// Rollback: with the bindings back in server.yaml, clear the session and
// machine the migration recorded — only where the row records exactly them.
export async function revertHostedBindings({ serverConfig, fleetStore, apply = false, log = console.log }) {
  const machines = serverConfig.cloudMachines || {}
  const rows = []
  for (const binding of (serverConfig.hostedEvents?.bindings || []).filter(entry => entry.claudeCloud)) {
    const machine = Object.keys(machines).filter(name => machines[name].accountContext === binding.claudeCloud.accountContext)
    const session = isCloudSessionId(binding.hostedThreadId) ? canonicalCloudSession(binding.hostedThreadId) : null
    const agent = await fleetStore.getAgent(binding.recipientId)
    const held = { session: agent?.metadata?.cloud_session_id ?? null, machine: agent?.metadata?.cloud_machine ?? null }
    const problem = machine.length !== 1 ? `${machine.length} cloudMachines entries use account context ${binding.claudeCloud.accountContext}`
      : !agent ? 'no agent row'
        : held.session === null && held.machine === null ? null
          : held.session !== session || held.machine !== machine[0] ? `row records cloud_session_id=${held.session} cloud_machine=${held.machine}, not this binding's`
            : null
    const clear = !problem && held.session !== null
    let outcome = problem ? `SKIP (${problem})` : !clear ? 'nothing recorded' : apply ? null : `would clear cloud_session_id=${session} cloud_machine=${machine[0]}`
    let failure = problem
    if (!outcome) {
      try {
        await fleetStore.updateAgentMeta(binding.recipientId, { cloud_session_id: null, cloud_machine: null })
        outcome = `cleared cloud_session_id=${session} cloud_machine=${machine[0]}`
      } catch (error) { failure = `write failed: ${error.message}`; outcome = `FAILED (${failure})` }
    }
    rows.push({ recipientId: binding.recipientId, session, problem: failure })
    log(`${binding.recipientId} ${session || binding.hostedThreadId}: ${outcome}`)
  }
  log(apply ? 'Reverted: these bindings route as before.' : 'Dry run: nothing changed. Re-run with --revert --apply.')
  return rows
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const extra = process.argv.slice(2).filter(arg => !['--apply', '--revert'].includes(arg))
  if (extra.length) { console.error(`Usage: migrate-hosted-bindings.mjs [--revert] [--apply]; unknown ${extra.join(' ')}`); process.exit(1) }
  const db = process.env.TLDA_FLEET_DB
  if (!db || !existsSync(db)) { console.error(`TLDA_FLEET_DB must name the server's existing fleet database (got ${JSON.stringify(db ?? null)})`); process.exit(1) }
  const apply = process.argv.includes('--apply')
  const { loadServerConfig } = await import('../../shared/config.mjs')
  const { FleetStore } = await import('../../server/lib/fleet-store.mjs')
  const fleetStore = new FleetStore(db, { taskDoc: false, ...(apply ? {} : { readonly: true }) })
  try {
    const rows = await (process.argv.includes('--revert') ? revertHostedBindings : migrateHostedBindings)({ serverConfig: loadServerConfig(), fleetStore, apply })
    process.exitCode = rows.some(row => row.problem) ? 1 : 0
  } finally { fleetStore.close() }
}

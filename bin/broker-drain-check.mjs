#!/usr/bin/env node
// The broker's half of the rollback gate (docs/messaging-broker.md, "Cutover"),
// run on the serving machine before the server moves back to the release
// without a broker. A daemon's buffer is empty once the broker has stored its
// records; what the broker holds is still undelivered:
//
//   UP          daemon records the server has not handled yet
//   NOTIFY_CTL  urgent notices and delegates no agent has taken yet
//
// Exit 0 only when both are empty. Anything else, including a broker that
// cannot be reached, exits 1 and says what it found. Read-only: it reads stream
// and consumer state and changes nothing. NOTIFY (ordinary notices, coalesced
// per agent) and UP_FAILED (records the server gave up on) are reported, not
// gated: the mail behind a notice stays in fleet.db, and a given-up record is
// already out of the delivery path.
import { connect } from '@nats-io/transport-node'
import { jetstreamManager } from '@nats-io/jetstream'
import { loadServerConfig } from '../shared/config.mjs'
import { brokerCredentials } from '../server/lib/fleet-broker.mjs'
import { NOTIFY_STREAM } from '../shared/fleet-notify-subjects.mjs'
import { DAEMON_STREAMS } from '../shared/fleet-daemon-subjects.mjs'

async function streamMessages(jsm, name) {
  try { return (await jsm.streams.info(name)).state.messages }
  catch (error) { if (error?.status === 404 || /stream not found/i.test(error?.message || '')) return 0; throw error }
}

// Per consumer, what it has not taken plus what it took and has not acknowledged.
async function waitingByConsumer(jsm, stream) {
  const waiting = []
  try {
    for await (const info of jsm.consumers.list(stream)) {
      const count = (info.num_pending || 0) + (info.num_ack_pending || 0)
      if (count) waiting.push({ consumer: info.name, count })
    }
  } catch (error) {
    if (!(error?.status === 404 || /stream not found/i.test(error?.message || ''))) throw error
  }
  return waiting
}

export async function brokerDrainCheck({ config, environment = process.env, connectImpl = connect, observedAt = new Date().toISOString() }) {
  const report = { observedAt, url: config?.url || null }
  if (!config) return { ...report, ok: false, reason: 'server.yaml has no broker section' }
  let nc
  try {
    nc = await connectImpl({ servers: config.url, name: 'tlda-broker-drain-check', timeout: 5000, reconnect: false, ...brokerCredentials(config, environment) })
  } catch (error) {
    return { ...report, ok: false, reason: `broker unreachable: ${error?.message || error}` }
  }
  try {
    const jsm = await jetstreamManager(nc)
    const up = await streamMessages(jsm, DAEMON_STREAMS.up)
    const failed = await streamMessages(jsm, DAEMON_STREAMS.failed)
    const urgent = await waitingByConsumer(jsm, NOTIFY_STREAM.ctl)
    const ordinary = await waitingByConsumer(jsm, NOTIFY_STREAM.msg)
    const urgentTotal = urgent.reduce((sum, row) => sum + row.count, 0)
    return { ...report, ok: up === 0 && urgentTotal === 0, up, failed, urgent, urgentTotal, ordinaryTotal: ordinary.reduce((sum, row) => sum + row.count, 0) }
  } catch (error) {
    return { ...report, ok: false, reason: `broker state unreadable: ${error?.message || error}` }
  } finally {
    await nc.close().catch(() => {})
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await brokerDrainCheck({ config: loadServerConfig().broker })
  const lines = [`${report.ok ? 'OK' : 'REFUSED'}: broker ${report.url ?? '(none)'}, observed ${report.observedAt}`]
  if (report.reason) lines.push(`  ${report.reason}`)
  else {
    lines.push(`  ${DAEMON_STREAMS.up}: ${report.up} daemon record(s) the server has not handled`)
    lines.push(`  ${NOTIFY_STREAM.ctl}: ${report.urgentTotal} urgent notice(s) not taken${report.urgent.length ? ` (${report.urgent.map(row => `${row.consumer} ${row.count}`).join(', ')})` : ''}`)
    lines.push(`  reported, not gated: ${NOTIFY_STREAM.msg} ${report.ordinaryTotal} ordinary notice(s) not taken; ${DAEMON_STREAMS.failed} ${report.failed} record(s) given up on`)
  }
  if (!report.ok) lines.push('  Nothing was changed.')
  console.log(lines.join('\n'))
  process.exit(report.ok ? 0 : 1)
}

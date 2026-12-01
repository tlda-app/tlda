import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ResilientWS } from '../../shared/fleet-transport.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('live chat receives only admitted status edges across a completion and a new turn', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'status-publication-'))
  const broker = await startTestBroker(dir)
  let server, daemon, reader, readerTransport
  t.after(async () => {
    readerTransport?.close()
    await daemon?.close()
    await stopServer(server)
    broker.stop()
    removeTempDir(dir)
  })
  server = await startServer({
    port: await unusedPort(), projectsDir: join(dir, 'projects'),
    fleetDb: join(dir, 'fleet.db'), env: broker.serverEnv,
  })
  readerTransport = new ResilientWS({
    url: () => server.origin.replace(/^http/, 'ws') + '/ws/fleet',
    label: 'status-publication-wire-test',
    connectAttemptTimeoutMs: 5000,
    socketOptions: () => ({ rejectUnauthorized: false }),
    onMessage: () => {},
  })
  readerTransport.connect()
  reader = readerTransport.ws
  assert.ok(reader, 'the shared transport creates the wire observer socket')
  await once(reader, 'open')
  daemon = await openBrokerDaemon({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'status-control', envName: 'test' })
  const edges = []
  const agent = 'fleet:worker'
  const barrier = 'fleet:barrier'
  const timestamp = n => new Date(1_000_000 + n).toISOString()
  const send = (id, activity, n) => daemon.socket.send({ type: 'agent-status', agent_id: id, activity, ts: timestamp(n) })
  reader.on('message', raw => {
    const { event, data } = JSON.parse(raw)
    if (event === 'agent-status' && data.agent === agent) edges.push([data.activity, data.ts])
  })
  let sequence = 0
  async function edge(activity, n) {
    // Another subject in the same ordered status consumer. Its broadcast proves
    // the worker edge was processed even when the server rightly emitted nothing.
    const at = ++sequence
    const seen = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reader.off('message', onMessage)
        reject(new Error('status barrier timed out'))
      }, 8000)
      function onMessage(raw) {
        const { event, data } = JSON.parse(raw)
        if (event !== 'agent-status' || data.agent !== barrier || data.ts !== timestamp(at)) return
        clearTimeout(timeout)
        reader.off('message', onMessage)
        resolve()
      }
      reader.on('message', onMessage)
    })
    send(agent, activity, n)
    await daemon.transport.flush()
    send(barrier, 'idle', at)
    await seen
  }

  await edge('thinking', 10)
  await edge('idle', 20)
  await edge('thinking', 10)
  assert.deepEqual(edges, [['thinking', timestamp(10)], ['idle', timestamp(20)]], 'completed turn remains idle')
  await edge('thinking', 30)
  await edge('idle', 20)
  await edge('compacting', 30)
  assert.deepEqual(edges.slice(2), [['thinking', timestamp(30)], ['compacting', timestamp(30)]],
    'delayed completion cannot clear new work; equal-time transitions still apply')
})

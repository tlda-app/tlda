// A daemon rpc-reply for a caller nobody is waiting for must still be acked --
// and the server must say so. The ack already happens (the envelope acks every
// envelope whose handler returns), but a reply for a dead caller was
// indistinguishable from one for a live caller, which is how a wedged control
// lane went unnoticed for days.
//
// This runs a real server on a real port with its own database, a real broker
// and the real daemon transport, because the property is about the wire: the
// server's own output must name the reply it acked with nobody waiting.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'

const RPC_ID = 'rpc-dead-caller-1'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

// The server speaks TLS only when it can read a cert pair, and the ambient
// pair (~/.config/tlda) sits behind the secrets fence: under an agent seat the
// server silently falls back to plain HTTP while a wss client fails with
// EPROTO, which is why the wss wire tests cannot run here. Point at a pair
// that exists nowhere instead, so the server takes its silent-HTTP branch on
// every machine and this test speaks plain ws deterministically. Transport
// security is irrelevant to the claim (the ack frame and the log line travel
// the same upgrade handler either way).
function startServer({ dir, dbPath, port, broker }) {
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath,
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_TLS_CERT: join(dir, 'no-such-cert.pem'),
      TLDA_TLS_KEY: join(dir, 'no-such-key.pem'),
      ...broker.serverEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  return { child, output: () => output }
}

async function waitForServer({ child, output }) {
  const deadline = Date.now() + 90_000
  while (!output().includes('Unified server running') || !output().includes('[broker] daemon link started')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output()}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output()}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function stopServer(child) {
  if (!child || child.exitCode != null) return
  child.kill('SIGTERM')
  await new Promise(resolve => child.once('exit', resolve))
}

async function openDaemon(broker, dir) {
  const ws = await openDaemonSocket({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'mini', envName: 'testing' })
  await helloAndWelcome(ws, { machineId: 'mini', envName: 'testing' })
  return { ws }
}

test('an rpc-reply for a dead caller is named in the log', { timeout: 180_000, ...NEED_NATS }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-rpc-reply-dead-caller-'))
  const dbPath = join(dir, 'fleet.db')
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const server = startServer({ dir, dbPath, port, broker })
  let daemon = null
  t.after(async () => {
    await daemon?.ws?.close()
    await stopServer(server.child)
    broker.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await waitForServer(server)
  daemon = await openDaemon(broker, dir)

  daemon.ws.send(JSON.stringify({
    type: 'rpc-reply',
    id: RPC_ID,
    result: { ok: true },
  }))

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !server.output().includes(RPC_ID)) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(
    server.output().includes(`rpc-reply ${RPC_ID} acked with no caller waiting`),
    `the server must name the dead-caller reply it acked; output tail: ${JSON.stringify(server.output().slice(-1500))}`,
  )
})

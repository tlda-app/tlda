// The daemon's sustained-gap signal reaches live subscribers with no
// server-side interpretation.
//
// A `channel-unreachable` verdict from the daemon — consecutive no-channel /
// channel-closed symptoms for an agent whose process is alive — is broadcast
// as observed and traced. Unlike `process-liveness` there is no roster
// verdict to flip (the agent IS awake; that is the point), so what crosses
// the wire IS the fix: asserted over a real daemon socket against a real
// server, reading the broadcast frame a subscriber actually receives.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startServer({ dir, dbPath, port }) {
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await sleep(25)
  }
  return child
}

async function openDaemon(port) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet-daemon`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const welcome = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('daemon welcome timed out')), 20_000)
    const onMessage = raw => {
      if (JSON.parse(String(raw)).type !== 'daemon-welcome') return
      clearTimeout(timeout)
      ws.off('message', onMessage)
      resolve()
    }
    ws.on('message', onMessage)
  })
  ws.send(JSON.stringify({
    type: 'daemon-hello', machine_id: 'unreach-wire', env_name: 'test',
    boot_id: 1, install_path: import.meta.dirname, hostname: 'test', version: 'test',
  }))
  await welcome
  return ws
}

async function openSubscriber(port, seen) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    if (message.event === 'channel-unreachable') seen.push(message.data)
  })
  return ws
}

async function waitForBroadcast(seen) {
  const deadline = Date.now() + 15_000
  for (;;) {
    if (seen.length) return seen[0]
    if (Date.now() >= deadline) throw new Error('channel-unreachable broadcast never arrived')
    await sleep(50)
  }
}

test('a daemon channel-unreachable verdict is broadcast as observed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-channel-unreachable-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    store.upsertAgent({ id: 'fleet:gap', friendly_name: 'gap', dead: false, human: false })
  } finally {
    store.close()
  }
  const port = await unusedPort()
  const child = await startServer({ dir, dbPath, port })
  try {
    const daemon = await openDaemon(port)
    try {
      const seen = []
      const subscriber = await openSubscriber(port, seen)
      try {
        daemon.send(JSON.stringify({
          type: 'channel-unreachable',
          agent_id: 'fleet:gap',
          symptom: 'no-channel',
          consecutive: 3,
          since: '2026-09-29T08:31:45.885Z',
          observed_at: '2026-09-29T08:41:33.150Z',
          trace_id: 'wake:gap-proof',
        }))
        const data = await waitForBroadcast(seen)
        assert.equal(data.agent, 'fleet:gap')
        assert.equal(data.symptom, 'no-channel')
        assert.equal(data.consecutive, 3)
        assert.equal(data.since, '2026-09-29T08:31:45.885Z')
        assert.equal(data.trace_id, 'wake:gap-proof')
      } finally {
        subscriber.close()
      }
    } finally {
      daemon.close()
    }
  } finally {
    if (child.exitCode == null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('exit', resolve))
    }
    removeTempDir(dir)
  }
})

test('a channel-unreachable verdict without an agent is dropped silently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-channel-unreachable-'))
  const dbPath = join(dir, 'fleet.db')
  const port = await unusedPort()
  const child = await startServer({ dir, dbPath, port })
  try {
    const daemon = await openDaemon(port)
    try {
      const seen = []
      const subscriber = await openSubscriber(port, seen)
      try {
        daemon.send(JSON.stringify({ type: 'channel-unreachable', consecutive: 2 }))
        await sleep(500)
        assert.equal(seen.length, 0, 'a verdict naming no agent must not broadcast')
      } finally {
        subscriber.close()
      }
    } finally {
      daemon.close()
    }
  } finally {
    if (child.exitCode == null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('exit', resolve))
    }
    removeTempDir(dir)
  }
})

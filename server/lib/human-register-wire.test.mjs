// A person registering in a browser is stored as a person. The register
// handler writes the row and then marks its mint subscriptions written; when
// that second write carried only the mark, the upsert stored `human` as false,
// and mail to that person was refused as "recipient has no daemon route".
import './test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('a browser registration is stored as a human', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'human-register-'))
  // Plain HTTP, whatever certificate this machine has: the test speaks ws://.
  process.env.TLDA_TLS_CERT = join(dir, 'no-cert.pem')
  process.env.TLDA_TLS_KEY = join(dir, 'no-key.pem')
  const port = await unusedPort()
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  const pending = new Map()
  let resolveOpen, rejectOpen
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject })
  const wire = new ResilientWS({
    url: () => `ws://127.0.0.1:${port}/ws/fleet`,
    label: 'human-register-wire-test',
    connectAttemptTimeoutMs: 5000,
    onOpen: () => resolveOpen(),
    onMessage: message => {
      const request = pending.get(message.id)
      if (!request) return
      if (message.error) request.reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error)))
      else request.resolve(message.result)
    },
    onClose: reason => {
      rejectOpen(new Error(`fleet wire closed: ${reason}`))
      rejectWsRequests(pending, request => new Error(`fleet wire closed during ${request.type}: ${reason}`))
    },
  })
  t.after(async () => {
    wire.close()
    await stopServer(server)
    rmSync(dir, { recursive: true, force: true })
  })
  wire.connect()
  await opened

  try {
    await startWsRequest({
      pending, id: 'register-1', type: 'register', deadlineMs: 20_000,
      send: () => wire.send({ type: 'register', id: 'register-1', agent_id: 'fleet:wire-person', name: 'wire-person', human: true }),
    })
  } catch (error) {
    assert.fail(`register refused: ${error.message}`)
  }

  const lookup = await fetch(`http://127.0.0.1:${port}/api/agents/lookup?ids=fleet:wire-person`).then(r => r.json())
  const row = lookup.agents?.[0]
  assert.ok(row, `no row for fleet:wire-person: ${JSON.stringify(lookup)}`)
  assert.equal(row.human, true, `stored as ${JSON.stringify({ human: row.human })}`)

  // This server has no broker section.
  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json())
  assert.equal(health.broker, 'off', `health: ${JSON.stringify(health)}`)
})

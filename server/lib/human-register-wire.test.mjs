// A person registering in a browser is stored as a person. The register
// handler writes the row and then marks its mint subscriptions written; when
// that second write carried only the mark, the upsert stored `human` as false,
// and mail to that person was refused as "recipient has no daemon route".
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('a browser registration is stored as a human', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'human-register-'))
  // Plain HTTP, whatever certificate this machine has: the test speaks ws://.
  process.env.TLDA_TLS_CERT = join(dir, 'no-cert.pem')
  process.env.TLDA_TLS_KEY = join(dir, 'no-key.pem')
  const port = await unusedPort()
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`)
  t.after(async () => {
    ws.close()
    await stopServer(server)
    rmSync(dir, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })

  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no register reply within 20s')), 20_000)
    ws.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== 'register-1') return
      clearTimeout(timer)
      resolve(message)
    })
    ws.send(JSON.stringify({ type: 'register', id: 'register-1', agent_id: 'fleet:wire-person', name: 'wire-person', human: true }))
  })
  assert.equal(reply.error, undefined, `register refused: ${JSON.stringify(reply.error)}`)

  const lookup = await fetch(`http://127.0.0.1:${port}/api/agents/lookup?ids=fleet:wire-person`).then(r => r.json())
  const row = lookup.agents?.[0]
  assert.ok(row, `no row for fleet:wire-person: ${JSON.stringify(lookup)}`)
  assert.equal(row.human, true, `stored as ${JSON.stringify({ human: row.human })}`)
})

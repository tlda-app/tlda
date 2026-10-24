// An agent can subscribe to its own direct mail. `to:me` is the first default
// subscription (MINT_SLOTS) and agent-launch asks for it through `subscribe`
// after minting an identity; the server refused it there, so identities minted
// that way had no subscription to mail addressed to them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

function request(ws, id, body) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply to ${id} within 20s`)), 20_000)
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(message)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ ...body, id }))
  })
}

test('subscribe accepts to:me and stores it for the owner', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'subscribe-to-me-'))
  // Plain HTTP, whatever certificate this machine has: the test speaks ws://.
  process.env.TLDA_TLS_CERT = join(dir, 'no-cert.pem')
  process.env.TLDA_TLS_KEY = join(dir, 'no-key.pem')
  const fleetDb = join(dir, 'fleet.db')
  const store = new FleetStore(fleetDb, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:fresh-mint', friendly_name: 'fresh-mint', registered_at: now, last_seen: now })
  store.close()
  const port = await unusedPort()
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb })
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`)
  t.after(async () => {
    ws.close()
    await stopServer(server)
    rmSync(dir, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })

  const subscribed = await request(ws, 'sub-1', { type: 'subscribe', caller: 'fleet:fresh-mint', query: 'to:me', notification_policy: 'immediate' })
  assert.equal(subscribed.error, undefined, `refused: ${JSON.stringify(subscribed.error)}`)

  const listed = await request(ws, 'list-1', { type: 'subscriptions', caller: 'fleet:fresh-mint' })
  const queries = (listed.result || []).map(row => row.query)
  assert.ok(queries.includes('to:me'), `held subscriptions: ${JSON.stringify(queries)}`)
})

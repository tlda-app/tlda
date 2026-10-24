// An agent can subscribe to its own direct mail. `to:me` is the first default
// subscription (MINT_SLOTS) and agent-launch asks for it through `subscribe`
// after minting an identity; the server refused it there, so identities minted
// that way had no subscription to mail addressed to them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { FleetStore } from './fleet-store.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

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

  const pending = new Map()
  let resolveOpen, rejectOpen
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject })
  const wire = new ResilientWS({
    url: () => `ws://127.0.0.1:${port}/ws/fleet`,
    label: 'subscribe-to-me-wire-test',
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
  let serial = 0
  const rpc = (type, payload) => {
    const id = `subscribe-to-me-${++serial}`
    return startWsRequest({ pending, id, type, deadlineMs: 20_000, send: () => wire.send({ id, type, ...payload }) })
  }

  let subscribed
  try {
    subscribed = await rpc('subscribe', { caller: 'fleet:fresh-mint', query: 'to:me', notification_policy: 'immediate' })
  } catch (error) {
    assert.fail(`refused: ${error.message}`)
  }
  assert.equal(subscribed?.query, 'to:me')

  const listed = await rpc('subscriptions', { caller: 'fleet:fresh-mint' })
  const queries = (listed || []).map(row => row.query)
  assert.ok(queries.includes('to:me'), `held subscriptions: ${JSON.stringify(queries)}`)
})

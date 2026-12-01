// A mint leaves one row per subscription it asked for. The server writes the
// mint's subscriptions when it reserves the shell; agent-launch then sent a
// `subscribe` for each of them again, and `subscribe` adds a row every time, so
// every minted agent held each default query twice.
import './test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { wsMintShell } from '../../agent-launch/register.mjs'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { mintSubscriptionsFor } from '../../shared/subscriptions.mjs'
import { readDaemonConfig } from '../../agent-launch/permission-ledger.mjs'
import { startServer, stopServer, unusedPort } from './unified-server-test-harness.mjs'

test('a mint leaves exactly one row per subscription it asked for', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mint-subscriptions-'))
  // The synthetic config defines only wire-test: an inherited environment name
  // (an agent's TLDA_ENV) must reach neither the launcher nor the server.
  const inheritedEnv = process.env.TLDA_ENV
  delete process.env.TLDA_ENV
  t.after(() => { if (inheritedEnv !== undefined) process.env.TLDA_ENV = inheritedEnv })
  // Plain HTTP, whatever certificate this machine has: the test speaks ws://.
  process.env.TLDA_TLS_CERT = join(dir, 'no-cert.pem')
  process.env.TLDA_TLS_KEY = join(dir, 'no-key.pem')
  const port = await unusedPort()
  const server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db') })
  const api = `http://127.0.0.1:${port}`
  t.after(async () => {
    await stopServer(server)
    rmSync(dir, { recursive: true, force: true })
  })
  // The daemon.yaml the mint reads its subscriptions from, with a named set on
  // top of the built-in slots.
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: wire-test', '  values:', '    wire-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""',
    'subscriptions:', '  default: watch', '  values:', '    watch:', '      - "to:reviewers"', '      - "doc:mint-wire-doc"', '',
  ].join('\n'))
  // Set after the server started: this is the minting machine's config, not
  // the server's.
  process.env.TLDA_CONFIG_DIR = configDir
  const wanted = mintSubscriptionsFor(readDaemonConfig()).map(s => s.query).sort()
  assert.deepEqual(wanted, ['doc:mint-wire-doc', 'to:me', 'to:my_labels', 'to:reviewers'])

  const minted = await wsMintShell({ api, name: 'mint-once', kind: 'claude', machineId: 'wire', envName: 'wire-test', timeoutMs: 20_000 })
  const fleetId = minted?.server_agent_id
  assert.match(fleetId || '', /^fleet:/, `mint returned ${JSON.stringify(minted)}`)

  const pending = new Map()
  let resolveOpen, rejectOpen
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject })
  const wire = new ResilientWS({
    url: () => `ws://127.0.0.1:${port}/ws/fleet?agent=${encodeURIComponent(fleetId)}`,
    label: 'mint-subscriptions-wire-test',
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
  t.after(() => wire.close())
  wire.connect()
  await opened

  const rows = await startWsRequest({
    pending, id: 'subscriptions-1', type: 'subscriptions', deadlineMs: 20_000,
    send: () => wire.send({ type: 'subscriptions', id: 'subscriptions-1', caller: fleetId, target: fleetId }),
  })
  const shown = JSON.stringify(rows.map(r => ({ id: r.subscription_id, query: r.query, adapter: r.adapter })))
  const held = rows.map(row => row.query).sort()
  assert.deepEqual(held, wanted, `rows held by ${fleetId}: ${shown}`)
  // A doc slot is a document monitor, as `subscribe` stores one; the rest are
  // ordinary subscriptions.
  for (const row of rows) {
    assert.equal(row.adapter, row.query.startsWith('doc:') ? 'document_monitor' : 'subscription', `rows held by ${fleetId}: ${shown}`)
  }
})

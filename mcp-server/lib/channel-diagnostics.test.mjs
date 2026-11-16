import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createBrokerInbox } from './broker-inbox.mjs'
import { createChannelDiagnostics } from './channel-diagnostics.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

async function logger(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-channel-diagnostics-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return createChannelDiagnostics({ directory, agentId: 'fleet:diagnostic-test', harness: 'muse' })
}

async function rows(log) {
  await log.flush()
  return (await readFile(log.file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
}

test('consumer status events retain one missing-consumer and missed-heartbeat line per transition', async t => {
  const log = await logger(t)
  const closed = Promise.withResolvers()
  let observed = 0
  const inbox = createBrokerInbox({
    url: 'ws://example.test/nats?token=private-token', agentId: 'fleet:diagnostic-test',
    surface: () => assert.fail('status observations must not deliver mail'),
    diagnostic: (event, detail) => { void log.record(event, detail) },
    loadClient: async () => ({
      wsconnect: async () => ({ close: async () => closed.resolve() }),
      jetstream: () => ({ consumers: { get: async stream => ({
        info: async () => ({ config: { ack_wait: 30e9 } }),
        consume: async () => ({
          closed: () => closed.promise, stop: () => closed.resolve(),
          async *status() {
            if (stream === 'NOTIFY') {
              yield { type: 'consumer_not_found', count: 1 }
              yield { type: 'consumer_not_found', count: 2 }
            } else {
              yield { type: 'heartbeats_missed', count: 1 }
              yield { type: 'heartbeats_missed', count: 2 }
            }
            observed++
          },
        }),
      }) } }),
    }),
  })
  t.after(() => inbox.stop())
  await inbox.start()
  for (const deadline = Date.now() + 1000; observed < 2 && Date.now() < deadline;) await delay(5)
  assert.equal(observed, 2)
  const events = await rows(log)
  for (const event of ['consumer.consumer_not_found', 'consumer.heartbeats-missed']) {
    const found = events.filter(row => row.event === event)
    assert.equal(found.length, 1, event)
    assert.equal(found[0].agent_id, 'fleet:diagnostic-test')
    assert.equal(found[0].pid, process.pid)
    assert.equal(found[0].harness, 'muse')
    assert.ok(Number.isFinite(Date.parse(found[0].at)))
    assert.match(found[0].consumer, /^notify_(msg|ctl)_/)
  }
  assert.equal(JSON.stringify(events).includes('private-token'), false)
  await inbox.stop()
  await log.flush()
})

test('repeated binding errors are suppressed; changed errors retain codes without their secret-bearing text', async t => {
  const log = await logger(t)
  const attempts = new Map()
  const inbox = createBrokerInbox({
    url: 'ws://example.test/nats?token=private-token', agentId: 'fleet:diagnostic-test', bindRetryMs: 5,
    surface: () => assert.fail('an unbound consumer cannot deliver mail'),
    diagnostic: (event, detail) => { void log.record(event, detail) },
    loadClient: async () => ({
      wsconnect: async () => ({ close: async () => {} }),
      jetstream: () => ({ consumers: { get: async stream => {
        const attempt = (attempts.get(stream) || 0) + 1
        attempts.set(stream, attempt)
        throw Object.assign(new Error(`${attempt > 4 ? 'changed' : 'missing'}: https://example.test/?token=private-token body=private-body password=private-password`), {
          api_error: { code: attempt > 2 ? 503 : 404, err_code: attempt > 2 ? 10008 : 10014 },
        })
      } } }),
    }),
  })
  t.after(() => inbox.stop())
  await inbox.start()
  const retried = () => attempts.size === 2 && [...attempts.values()].every(count => count >= 6)
  for (const deadline = Date.now() + 1000; !retried() && Date.now() < deadline;) await delay(5)
  assert.ok(retried())
  await inbox.stop()
  const events = await rows(log)
  const errors = events.filter(row => row.event === 'consumer.bind-error')
  assert.equal(errors.length, 6, 'changed codes and changed messages each produce one line per consumer')
  assert.deepEqual(errors.map(row => row.status).sort(), [404, 404, 503, 503, 503, 503])
  assert.equal(new Set(errors.map(row => row.error_fingerprint)).size, 2)
  for (const secret of ['private-token', 'private-body', 'private-password', 'https://']) {
    assert.equal(JSON.stringify(events).includes(secret), false, secret)
  }
  log.exit(0, 'stdin-end')
  assert.equal((await rows(log)).at(-1).reason, 'stdin-end')
})

test('the real MCP retains startup and exit when its harness discards stderr', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-process-diagnostics-'))
  await writeFile(join(directory, 'daemon.yaml'), 'environments:\n  default: diagnostic-test\n  values:\n    diagnostic-test:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
  await writeFile(join(directory, 'server.yaml'), '{}')
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('FLEET_') || key.startsWith('TLDA_')) delete env[key]
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, '../index.mjs')], stderr: 'ignore',
    env: { ...env, TLDA_CONFIG_DIR: directory, TLDA_ENV: 'diagnostic-test', FLEET_HARNESS: 'muse', TLDA_MCP_FLEET_ONLY: '1' } })
  const client = new Client({ name: 'channel-log-proof', version: '1' })
  t.after(async () => { await client.close(); await rm(directory, { recursive: true, force: true }) })
  await client.connect(transport)
  const files = await readdir(join(directory, 'mcp-logs'))
  assert.equal(files.length, 1, 'one MCP-owned file for this process')
  const file = join(directory, 'mcp-logs', files[0])
  let started = ''
  for (const deadline = Date.now() + 3000; Date.now() < deadline;) {
    started = await readFile(file, 'utf8')
    if (started.includes('process.started')) break
    await delay(5)
  }
  assert.match(started, /process.started/)
  await client.close()
  const events = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events[0].event, 'process.started')
  assert.equal(events[0].harness, 'muse')
  assert.notEqual(events[0].pid, process.pid)
  assert.equal(events[0].parent_pid, process.pid)
  assert.equal(events.at(-1).event, 'process.exit')
  assert.equal(events.at(-1).code, 0)
  assert.equal(events.at(-1).reason, 'stdin-end')
})

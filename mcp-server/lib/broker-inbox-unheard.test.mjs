// A notice shown to a Claude before it is known to listen (no tool call yet)
// is handed back to the broker and shown again, until it is heard or the
// retries run out. A real nats-server; the agent's stream and consumer are
// made, and the notice published, from a child process as the server would.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { createBrokerInbox } from './broker-inbox.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const skip = spawnSync(NATS_SERVER, ['--version']).status !== 0 && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const REPO = join(import.meta.dirname, '..', '..')
const url = path => pathToFileURL(join(REPO, path)).href

async function unusedPort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function broker(t, agentId, { ackWait = '30s' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-inbox-unheard-'))
  const port = await unusedPort()
  const wsPort = await unusedPort()
  writeFileSync(join(dir, 'nats.conf'), `listen: 127.0.0.1:${port}\njetstream { store_dir: "${join(dir, 'js')}" }\nwebsocket { listen: "127.0.0.1:${wsPort}"\n no_tls: true }\n`)
  const nats = spawn(NATS_SERVER, ['-c', join(dir, 'nats.conf')], { stdio: 'ignore' })
  t.after(() => { nats.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) })
  const admin = script => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { connect } from '@nats-io/transport-node'
      import { jetstreamManager, jetstream } from '@nats-io/jetstream'
      import { NOTIFY_CLASSES, NOTIFY_STREAM, notifySubject } from '${url('shared/fleet-notify-subjects.mjs')}'
      import { notifyConsumerConfig, notifyStreamConfigs } from '${url('server/lib/fleet-broker.mjs')}'
      const nc = await connect({ servers: '127.0.0.1:${port}' })
      const jsm = await jetstreamManager(nc)
      const agentId = ${JSON.stringify(agentId)}
      ${script}
      await nc.close()`], { cwd: REPO, encoding: 'utf8' })
    if (run.status !== 0) throw new Error(run.stderr)
  }
  for (const deadline = Date.now() + 10_000; ;) {
    try {
      admin(`for (const stream of notifyStreamConfigs({ maxBytes: 1048576, maxAge: '1h', duplicateWindow: '1m' })) await jsm.streams.add(stream)
        for (const cls of NOTIFY_CLASSES) await jsm.consumers.add(NOTIFY_STREAM[cls], notifyConsumerConfig(agentId, cls, '${ackWait}'))`)
      break
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(200)
    }
  }
  const publish = text => admin(`await jetstream(nc).publish(notifySubject(agentId, 'msg'), JSON.stringify({ v: 2, recipient: agentId, text: ${JSON.stringify(text)}, priority: 'normal', unread: 1 }))`)
  return { wsUrl: `ws://127.0.0.1:${wsPort}`, publish }
}

test('a notice shown before the first tool call is shown again until it is heard', { skip, timeout: 60_000 }, async (t) => {
  const agentId = 'fleet:unheard-then-heard'
  const { wsUrl, publish } = await broker(t, agentId)
  const shown = []
  let heard = false
  const inbox = createBrokerInbox({ url: wsUrl, agentId, surface: async payload => { shown.push({ at: Date.now(), text: payload.text }); return true }, heard: () => heard, unheardRetryDelaysMs: [500, 500, 500] })
  t.after(() => inbox.stop())
  await inbox.start()
  publish('📬 Check your inbox().')
  for (const deadline = Date.now() + 10_000; shown.length < 2 && Date.now() < deadline;) await sleep(50)
  assert.equal(shown.length, 2, 'shown again while no tool has been called')
  assert.ok(shown[1].at - shown[0].at >= 400, `after the delay (${shown[1].at - shown[0].at}ms)`)
  heard = true
  for (const deadline = Date.now() + 5000; shown.length < 3 && Date.now() < deadline;) await sleep(50)
  assert.equal(shown.length, 3)
  await sleep(2000)
  assert.equal(shown.length, 3, 'acknowledged once heard: not shown again')
})

test('a notice never heard is shown once per retry, then acknowledged', { skip, timeout: 60_000 }, async (t) => {
  const agentId = 'fleet:never-heard'
  const { wsUrl, publish } = await broker(t, agentId)
  const shown = []
  const inbox = createBrokerInbox({ url: wsUrl, agentId, surface: async () => { shown.push(Date.now()); return true }, heard: () => false, unheardRetryDelaysMs: [300, 300] })
  t.after(() => inbox.stop())
  await inbox.start()
  publish('📬 Check your inbox().')
  await sleep(4000)
  assert.equal(shown.length, 3, 'the first showing and one per retry')
})

test('a heard harness acknowledges the first showing', { skip, timeout: 60_000 }, async (t) => {
  const agentId = 'fleet:heard'
  const { wsUrl, publish } = await broker(t, agentId)
  const shown = []
  const inbox = createBrokerInbox({ url: wsUrl, agentId, surface: async () => { shown.push(Date.now()); return true }, unheardRetryDelaysMs: [300, 300] })
  t.after(() => inbox.stop())
  await inbox.start()
  publish('📬 Check your inbox().')
  await sleep(3000)
  assert.equal(shown.length, 1)
})

test('a notice that keeps failing is given up after the bound and recorded, not redelivered forever', { skip, timeout: 60_000 }, async (t) => {
  const agentId = 'fleet:bounded-failure'
  const { wsUrl, publish } = await broker(t, agentId)
  const shown = []
  const gaveUp = []
  const inbox = createBrokerInbox({
    url: wsUrl, agentId, redeliverAfterFailureMs: 200, maxFailedDeliveries: 3,
    surface: async () => { shown.push(Date.now()); throw new Error('pane would not take it') },
    gaveUp: record => gaveUp.push(record),
  })
  t.after(() => inbox.stop())
  await inbox.start()
  publish('📬 Check your inbox().')
  await sleep(4000)
  assert.equal(shown.length, 3, 'three showings, then none')
  assert.deepEqual(gaveUp, [{ text: '📬 Check your inbox().', attempts: 3, error: 'pane would not take it' }])
})

test('a notice held for a person typing is offered again with when it was first held, past ack_wait, and shown once', { skip, timeout: 60_000 }, async (t) => {
  // Held in the MCP, a notice outlived the consumer's ack_wait and was
  // delivered a second time; handed back instead, it is offered again on the
  // inbox's schedule and carries when its hold began, so the harness can
  // bound it (fleet-tools.mjs waitingForTypist).
  const agentId = 'fleet:held-for-typist'
  const { wsUrl, publish } = await broker(t, agentId, { ackWait: '1s' })
  const offers = []
  const shown = []
  const gaveUp = []
  const inbox = createBrokerInbox({
    url: wsUrl, agentId, holdRecheckMs: 300, maxFailedDeliveries: 1, gaveUp: info => gaveUp.push(info),
    surface: async (payload, hold) => {
      offers.push({ at: Date.now(), heldSinceMs: hold?.heldSinceMs ?? null })
      if (offers.length < 8) return 'hold'
      shown.push(payload.text)
      return true
    },
  })
  t.after(() => inbox.stop())
  await inbox.start()
  publish('📬 Check your inbox().')
  for (const deadline = Date.now() + 15_000; shown.length < 1 && Date.now() < deadline;) await sleep(50)
  assert.deepEqual(shown, ['📬 Check your inbox().'])
  assert.equal(offers[0].heldSinceMs, null, 'the first offer has not been held')
  const since = offers[1].heldSinceMs
  assert.ok(Number.isFinite(since))
  assert.ok(offers.slice(1).every(offer => offer.heldSinceMs === since), 'every later offer carries when the hold began')
  assert.ok(offers.at(-1).at - offers[0].at > 1000, 'the hold outlasted ack_wait')
  assert.deepEqual(gaveUp, [], 'a hold is not a failed delivery')
  await sleep(2500)
  assert.equal(shown.length, 1, 'shown once: not delivered again after the hold outlasted ack_wait')
  assert.equal(offers.length, 8, 'no offer beyond the one that showed it')
})

// A durable record the broker could never accept is refused when it is sent,
// not buffered. The client refuses a publish over the broker's max_payload
// before sending it, and that refusal is not a timeout: buffered, such a
// record sat at the head of the buffer, retried every 30 s, with every record
// behind it. Replies carry source files, so a reply is the record that can
// reach the limit; its caller is answered with the refusal instead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TimeoutError } from '@nats-io/nats-core'

import { createDaemonBrokerTransport, RECORD_TOO_LARGE } from './broker-transport.mjs'
import { createMachineRpc } from './machine-rpc.mjs'
import { sendActivityEvents } from '../agent-runtime/activity-send.mjs'

const quiet = { info() {}, warn() {}, error() {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function idle() {
  let release
  const done = new Promise(resolve => { release = resolve })
  return {
    stop: () => release(),
    [Symbol.asyncIterator]() { return { next: () => done.then(() => ({ done: true })), return: async () => ({ done: true }) } },
  }
}

// A broker announcing `maxPayload`, refusing anything larger as the client does.
function broker(maxPayload) {
  const stored = []
  const subscription = idle()
  const status = idle()
  const nc = {
    info: { max_payload: maxPayload },
    subscribe: () => subscription,
    status: () => status,
    publish() {},
    flush: async () => {},
    close: async () => { subscription.stop(); status.stop() },
  }
  const js = {
    async publish(subject, payload) {
      if (Buffer.byteLength(payload) > maxPayload) throw new Error('max_payload size exceeded')
      stored.push(JSON.parse(payload))
      return { seq: stored.length }
    },
  }
  return { stored, loadClient: async () => ({ wsconnect: async () => nc, jetstream: () => js, TimeoutError }) }
}

function transport(t, b) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-oversize-'))
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org', token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), onFrame: () => {}, log: quiet, loadClient: b.loadClient,
    heartbeatIntervalMs: 60_000,
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })
  return daemon
}

async function drained(daemon) {
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 5_000) await sleep(5)
}

test('a record over the broker\'s announced limit is refused at send, and the records behind it go', async t => {
  const b = broker(8 * 1024)
  const daemon = transport(t, b)
  await daemon.start()
  daemon.send({ type: 'activity-event', n: 0 })
  assert.throws(() => daemon.send({ type: 'activity-event', n: 1, text: 'x'.repeat(10 * 1024) }), error => {
    assert.equal(error.code, RECORD_TOO_LARGE)
    assert.match(error.message, /^activity-event of \d+ bytes on up\.mini:testing\.other exceeds the 7168 bytes the broker's limit leaves for one record; not sent$/)
    return true
  })
  daemon.send({ type: 'activity-event', n: 2 })
  await drained(daemon)
  assert.equal(daemon.bufferDepth(), 0, 'nothing is left behind a record that could never go')
  assert.deepEqual(b.stored.map(r => r.n), [0, 2])
})

test('before the first connection the limit is nats-server\'s default of 1 MB', async t => {
  const daemon = transport(t, broker(1024 * 1024))
  assert.throws(() => daemon.send({ type: 'activity-event', text: 'x'.repeat(1024 * 1024) }), { code: RECORD_TOO_LARGE })
  daemon.send({ type: 'activity-event', text: 'x'.repeat(512 * 1024) })
  assert.equal(daemon.bufferDepth(), 1)
})

test('a reply too large for the broker reaches its caller as an error, not as silence', async t => {
  const b = broker(8 * 1024)
  const daemon = transport(t, b)
  await daemon.start()
  const rpc = createMachineRpc({ sendMsg: message => daemon.send(message), log: quiet })
  rpc.register({ 'read-file': async () => ({ file: 'decks/long.qmd', content: 'x'.repeat(10 * 1024) }) })
  await rpc.handleRpc({ type: 'rpc', id: 'read-1', op: 'read-file', file: 'decks/long.qmd' })
  await drained(daemon)
  const replies = b.stored.filter(r => r.type === 'rpc-reply')
  assert.equal(replies.length, 1)
  assert.equal(replies[0].id, 'read-1')
  assert.equal(replies[0].reason, 'reply-too-large')
  assert.match(replies[0].error, /^rpc-reply of \d+ bytes on up\.mini:testing\.control exceeds the 7168 bytes the broker's limit leaves/)
  assert.equal(replies[0].result, undefined)
})

test('a Write of a large file is sent with its input bounded as the server stores it', async t => {
  const b = broker(1024 * 1024)
  const daemon = transport(t, b)
  await daemon.start()
  const content = 'x'.repeat(2 * 1024 * 1024)
  const sent = sendActivityEvents('fleet:a', [
    { tool: 'Write', arg: 'big.qmd', input: { file_path: 'big.qmd', content }, ts: 1 },
  ], message => daemon.send(message))
  assert.equal(sent, true)
  await drained(daemon)
  assert.equal(b.stored.length, 1)
  assert.equal(b.stored[0].input.file_path, 'big.qmd')
  assert.equal(b.stored[0].input.content, `${'x'.repeat(16_000)}\n[truncated ${content.length - 16_000} chars]`)
})

test('an activity card still too large after the bounds goes without the input, and the cards after it go', async t => {
  // A Write of a large file carries the whole file as the card's input.
  // Thrown on, the refusal stopped the transcript tail delivering it, and the
  // tail re-read the same record at every restart.
  const b = broker(8 * 1024)
  const daemon = transport(t, b)
  await daemon.start()
  const sent = sendActivityEvents('fleet:a', [
    { tool: 'Write', arg: 'big.qmd', input: { file_path: 'big.qmd', content: 'x'.repeat(10 * 1024) }, ts: 1 },
    { tool: 'Read', arg: 'small.qmd', input: { file_path: 'small.qmd' }, ts: 2 },
  ], message => daemon.send(message))
  assert.equal(sent, true)
  await drained(daemon)
  assert.deepEqual(b.stored.map(r => [r.tool, r.arg, r.input]), [
    ['Write', 'big.qmd', null],
    ['Read', 'small.qmd', { file_path: 'small.qmd' }],
  ])
})

// Adapter controls only: fake command boundaries never contact a real thread,
// terminal or broker. Live recipient acceptance is a separate rollout check.
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { acquirePaneInputLock } from '../shared/pane-input-lock.mjs'
import { createBrokerInbox } from './lib/broker-inbox.mjs'
import { NOTIFY_STREAM } from '../shared/fleet-notify-subjects.mjs'

const root = mkdtempSync(join(tmpdir(), 'native-codex-adapter-'))
Object.assign(process.env, {
  FLEET_ID: 'fleet:native-queue-test', FLEET_HARNESS: 'codex',
  FLEET_TMUX_SESSION: 'native-queue-test', TLDA_PANE_INPUT_DIR: join(root, 'locks'),
  TLDA_CONFIG_DIR: root, TLDA_ENV: 'native-queue-test',
  CODEX_THREAD_ID: '11111111-2222-4333-8444-555555555555', CODEX_HOME: root,
  PATH: `${root}:${process.env.PATH}`, NATIVE_QUEUE_TEST_ROOT: root,
})
writeFileSync(join(root, 'daemon.yaml'), 'environments:\n  default: native-queue-test\n  values:\n    native-queue-test:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
writeFileSync(join(root, 'codex'), `#!${process.execPath}
const fs = require('node:fs'), p = process.env.NATIVE_QUEUE_TEST_ROOT;
const ti = process.argv.indexOf('--thread');
const argThread = ti >= 0 ? process.argv[ti + 1] : '';
fs.appendFileSync(p+'/calls', JSON.stringify({args:process.argv.slice(2),home:process.env.CODEX_HOME})+'\\n');
if(fs.readFileSync(p+'/mode','utf8')==='fail') { console.error('response lost'); process.exit(1); }
console.log('Queued message aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee for thread '+argThread+'.');
`, { mode: 0o755 })
writeFileSync(join(root, 'tmux'), `#!${process.execPath}
const fs = require('node:fs'), p = process.env.NATIVE_QUEUE_TEST_ROOT;
fs.appendFileSync(p+'/tmux-calls', JSON.stringify(process.argv.slice(2))+'\\n');
if(process.argv[2]==='list-clients') { console.log('/dev/test'); process.exit(0); }
if(process.argv[2]!=='capture-pane') { console.error('terminal writes forbidden'); process.exit(1); }
console.log('• Working (7s • esc to interrupt)\\n\\n› retained attached draft\\n\\n  tab to queue message                                    95% context left');
`, { mode: 0o755 })

const { deliverChannelNotice, recordInboxNoticeRead, __resetTerminalNoticeGateForTest, __setFleetTransportForTest, CODEX_NOTIFY_DELIVERIES } = await import('./fleet-tools.mjs')
const notice = '📬 Check your inbox(). You have a message from a: change a document'
const meta = { fromBroker: true, priority: 'normal', unread: 1, eventIds: [100] }
const calls = () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
beforeEach(() => {
  __resetTerminalNoticeGateForTest()
  writeFileSync(join(root, 'calls'), '')
  writeFileSync(join(root, 'tmux-calls'), '')
  writeFileSync(join(root, 'mode'), 'ok')
  __setFleetTransportForTest({ ephemeral: async () => ({ count: 1 }) })
})
after(() => rmSync(root, { recursive: true, force: true }))

test('ordinary dispatch queues the pointer without reading or writing the composer', async () => {
  assert.equal(await deliverChannelNotice(notice, meta), true)
  assert.deepEqual(calls(), [{ args: ['queue', '--thread', process.env.CODEX_THREAD_ID, '--message', '📬 Check your inbox().'], home: root }])
  assert.equal(readFileSync(join(root, 'tmux-calls'), 'utf8'), '')
})

test('ordinary dispatch resolves thread UUID from MintStore when CODEX_THREAD_ID is absent from MCP env', async () => {
  const { MintStore } = await import('../daemon/mint-store.mjs')
  const mintId = 'mint-codex-no-env-thread'
  const boundThreadId = '22222222-3333-4444-8555-666666666666'
  const store = new MintStore(join(root, 'daemon-mints.sqlite'), { defaultEnvName: 'native-queue-test' })
  store.setFact(mintId, 'fleet_id', process.env.FLEET_ID)
  store.setFact(mintId, 'session_id', boundThreadId)
  store.close()
  const prevThread = process.env.CODEX_THREAD_ID
  const prevMint = process.env.FLEET_MINT_ID
  delete process.env.CODEX_THREAD_ID
  process.env.FLEET_MINT_ID = mintId
  try {
    assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [200] }), true)
    assert.deepEqual(calls(), [{ args: ['queue', '--thread', boundThreadId, '--message', '📬 Check your inbox().'], home: root }])
    assert.equal(readFileSync(join(root, 'tmux-calls'), 'utf8'), '')
  } finally {
    process.env.CODEX_THREAD_ID = prevThread
    if (prevMint === undefined) delete process.env.FLEET_MINT_ID
    else process.env.FLEET_MINT_ID = prevMint
  }
})

test('accepted reminders coalesce and an inbox read permits the next reminder', async () => {
  assert.equal(await deliverChannelNotice(notice, meta), true)
  assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [101] }), true)
  assert.equal(calls().length, 1)
  recordInboxNoticeRead({ eventIds: [100, 101] })
  assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [102] }), true)
  assert.equal(calls().length, 2)
  assert.equal(await deliverChannelNotice(notice, meta), true, 'already-read message suppressed')
  assert.equal(calls().length, 2)
})

test('canonical unread zero suppresses a stale reminder after inbox read', async () => {
  recordInboxNoticeRead({ eventIds: [99] })
  __setFleetTransportForTest({ ephemeral: async () => ({ count: 0 }) })
  assert.equal(await deliverChannelNotice(notice, meta), true)
  assert.equal(calls().length, 0)
})

test('a failed enqueue does not latch the gate and an explicit retry can submit', async () => {
  writeFileSync(join(root, 'mode'), 'fail')
  await assert.rejects(deliverChannelNotice(notice, meta), /acceptance unconfirmed/)
  writeFileSync(join(root, 'mode'), 'ok')
  assert.equal(await deliverChannelNotice(notice, meta), true)
  assert.equal(calls().length, 2)
  assert.ok(calls().every(call => call.args.at(-1) === '📬 Check your inbox().'))
  assert.equal(readFileSync(join(root, 'tmux-calls'), 'utf8'), '')
})

test('the existing pane lock returns hold without native submission', async () => {
  const lock = await acquirePaneInputLock(process.env.FLEET_TMUX_SESSION)
  try { assert.equal(await deliverChannelNotice(notice, meta), 'hold') }
  finally { lock.release() }
  assert.equal(calls().length, 0)
})

test('urgent inbox and non-inbox controls retain the existing terminal route', async () => {
  for (const [text, metadata] of [[notice, { ...meta, priority: 'urgent' }], ['Stop now', meta]]) {
    assert.equal(await deliverChannelNotice(text, metadata), 'hold', 'existing route holds behind the test draft')
  }
  assert.equal(calls().length, 0)
  assert.ok(readFileSync(join(root, 'tmux-calls'), 'utf8').includes('capture-pane'))
})

test('actual broker handling NAKs uncertainty, ACKs acceptance and retains its failure budget', { timeout: 15_000 }, async () => {
  const callbacks = new Map(), stopped = [], failures = []
  const inbox = createBrokerInbox({
    url: 'ws://127.0.0.1:1/nats', agentId: process.env.FLEET_ID, maxFailedDeliveries: CODEX_NOTIFY_DELIVERIES,
    gaveUp: failure => failures.push(failure),
    surface: (payload, state) => deliverChannelNotice(payload.text, { ...meta, eventIds: payload.eventIds }, state),
    loadClient: async () => ({
      wsconnect: async () => ({ close: async () => {} }),
      jetstream: () => ({ consumers: { get: async stream => ({
        info: async () => ({ config: { ack_wait: 30e9 } }),
        consume: async ({ callback }) => {
          callbacks.set(stream, callback)
          let stop
          const closed = new Promise(resolve => { stop = resolve })
          stopped.push(stop)
          return { closed: () => closed, stop }
        },
      }) } }),
    }),
  })
  await inbox.start()
  while (!callbacks.has(NOTIFY_STREAM.msg)) await new Promise(resolve => setImmediate(resolve))
  const deliver = (seq, eventId) => new Promise(resolve => callbacks.get(NOTIFY_STREAM.msg)({
    subject: 'fleet.notify.test.msg', seq, info: { deliveryCount: 1 }, working: () => {},
    json: () => ({ recipient: process.env.FLEET_ID, text: notice, eventIds: [eventId] }),
    nak: ms => resolve(['nak', ms]), ack: () => resolve(['ack']), term: () => resolve(['term']),
  }))
  try {
    writeFileSync(join(root, 'mode'), 'fail')
    assert.deepEqual(await deliver(1, 100), ['nak', 30_000])
    writeFileSync(join(root, 'mode'), 'ok')
    assert.deepEqual(await deliver(1, 100), ['ack'])
    assert.equal(calls().length, 2)
    recordInboxNoticeRead({ eventIds: [100] })
    writeFileSync(join(root, 'mode'), 'fail')
    assert.deepEqual(await deliver(2, 101), ['nak', 30_000])
    assert.deepEqual(await deliver(2, 101), ['nak', 30_000])
    assert.deepEqual(await deliver(2, 101), ['term'])
    assert.equal(failures.length, 1)
    assert.equal(failures[0].attempts, 3)
    assert.match(failures[0].error, /acceptance unconfirmed/)
  } finally { await inbox.stop(); stopped.forEach(stop => stop()) }
})

test('mid-turn inbox() reads do not stack duplicate codex queue doorbells while one remains unpopped in queue_1.sqlite', async () => {
  const { default: Database } = await import('better-sqlite3')
  const dbPath = join(root, 'queue_1.sqlite')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `)
  try {
    assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [301] }), true)
    assert.equal(calls().length, 1)
    // Simulate Codex storing the queued doorbell until task_complete.
    db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run(
      'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      process.env.CODEX_THREAD_ID,
      JSON.stringify({ UserInput: { content: [{ type: 'text', text: '📬 Check your inbox().', text_elements: [] }] } }),
      1, Date.now(), Date.now(),
    )
    // Agent polls inbox() mid-turn repeatedly while new messages arrive — must NOT stack more queue entries!
    for (const id of [302, 303, 304, 305]) {
      recordInboxNoticeRead({ eventIds: [id - 1] })
      assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [id] }), true)
    }
    assert.equal(calls().length, 1, 'zero duplicate codex queue calls while doorbell sits unpopped')

    // Once task_complete pops the queued doorbell, a subsequent message after inbox() enqueues cleanly.
    db.prepare('DELETE FROM queued_items').run()
    recordInboxNoticeRead({ eventIds: [305] })
    assert.equal(await deliverChannelNotice(notice, { ...meta, eventIds: [306] }), true)
    assert.equal(calls().length, 2)
  } finally {
    db.close()
    rmSync(dbPath, { force: true })
  }
})

import assert from 'node:assert/strict'
import https from 'node:https'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import Database from 'better-sqlite3'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import {
  formatInboxContent,
  formatInboxText,
  formatRecipientStatusSummary,
  resolveInboxMessage,
  resolveMarkdownImagesForMcp,
} from '../../mcp-server/fleet-tools.mjs'
import { FleetStore } from './fleet-store.mjs'
import { choiceTaskChips } from '../../src/shapes/fleet-task-inbox.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'
import { NOTIFY_STREAM, notifyDurable } from '../../shared/fleet-notify-subjects.mjs'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`))
          return
        }
        try {
          resolve(JSON.parse(body))
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
  })
}

// One construction site for the whole file. Eleven copies of this three-line
// open-and-await had drifted in against an allowlist pinning two, which is how
// the boundary guard's count stops meaning anything.
async function openFleetWs(port) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return ws
}

function request(ws, id, type, payload) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      ws.off('message', onMessage)
      if (message.error) reject(new Error(message.error))
      else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...payload }))
  })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('chat and roster expose broker channel health without changing awake or restarting the process', { ...NEED_NATS, timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-channel-health-'))
  t.after(() => removeTempDir(dir))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  for (const name of ['sender', 'recipient']) {
    await store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], registered_at: now, last_seen: now })
  }
  for (const [id, delegator] of [['awake-report', 'fleet:recipient'], ['sleep-report', 'fleet:recipient'],
    ['progress-report', 'fleet:recipient'], ['unassigned-report', null]]) {
    await store.upsertTask({ id, agent: 'fleet:sender', description: id,
      delegated_by: delegator, delegated_at: now, status: 'working' })
  }
  // An observer has a matching tap, but the task only designates its delegator.
  await store.upsertAgent({ id: 'fleet:observer', friendly_name: 'observer', labels: ['fleet:recipient'],
    registered_at: now, last_seen: now })
  await store.ensureSubscription({ owner: 'fleet:observer', query: 'from:sender', notificationPolicy: 'immediate' })
  store.setAgentDaemonRoute('fleet:recipient', 'channel-health:test')
  await store.ensureSubscription({ owner: 'fleet:recipient', query: 'to:me', notificationPolicy: 'immediate' })
  await store.close()
  const broker = await startTestBroker(dir)
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath, TLDA_DEV_SERVER: '1', TLDA_ENV: 'wire-test', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', ...broker.serverEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let daemon, ws, nc, messages, mcp
  let releaseWake, holdWake = false
  const wakeFinished = new Promise(resolve => { releaseWake = resolve })
  try {
    await waitForServer(child)
    daemon = await openBrokerDaemon({ brokerHttpUrl: broker.wsUrl, dir, machineId: 'channel-health', envName: 'test',
      reply: msg => msg.op === 'notification-symptom' && holdWake ? wakeFinished : { ok: true },
    })
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:recipient', alive: true })
    const roster = async () => (await getJson(`https://127.0.0.1:${port}/api/fleet-table?filter=recipient`)).agents.find(agent => agent.id === 'fleet:recipient')
    let row
    const deadline = Date.now() + 15_000
    do {
      row = await roster()
      if (row.status === 'awake') break
      await sleep(50)
    } while (Date.now() < deadline)
    assert.equal(row.status, 'awake')
    assert.equal(row.channel_health.symptom, 'no-channel')
    assert.ok(Number.isFinite(Date.parse(row.channel_health.observed_at)))

    const mcpConfig = join(dir, 'mcp-config')
    mkdirSync(mcpConfig)
    const base = `https://127.0.0.1:${port}`
    writeFileSync(join(mcpConfig, 'daemon.yaml'), `environments:\n  default: wire-test\n  values:\n    wire-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
    writeFileSync(join(mcpConfig, 'server.yaml'), '{}')
    const mcpEnv = { ...process.env }
    for (const key of Object.keys(mcpEnv)) if (key.startsWith('FLEET_') || key.startsWith('TLDA_AGENT_') || key.startsWith('TLDA_TOKEN')) delete mcpEnv[key]
    const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, '../../mcp-server/index.mjs')], stderr: 'pipe',
      env: { ...mcpEnv, TLDA_CONFIG_DIR: mcpConfig, TLDA_ENV: 'wire-test', FLEET_ID: 'fleet:sender', FLEET_HARNESS: 'claude', TLDA_MCP_FLEET_ONLY: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0' } })
    transport.stderr?.resume()
    mcp = new Client({ name: 'channel-health-proof', version: '1' })
    await mcp.connect(transport)
    const shownRoster = async () => {
      const result = await mcp.callTool({ name: 'roster', arguments: { filter: 'recipient' } })
      assert.ok(!result.isError, JSON.stringify(result))
      return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    }
    assert.match(await shownRoster(), /recipient\s+awake.*channel: no reader \(observed /)

    nc = await connect({ servers: broker.natsUrl, user: 'tlda-server', pass: broker.password })
    const jsm = await jetstreamManager(nc)
    await assert.rejects(jsm.consumers.info(NOTIFY_STREAM.msg, notifyDurable('fleet:recipient', 'msg')), error => error.status === 404,
      'a roster observation must not create a consumer')
    ws = await openFleetWs(port)
    const sent = await request(ws, 1, 'chat', { from: 'fleet:sender', to: 'recipient', message: 'missing channel proof', _tempId: 'channel-health-absent' })
    const receipt = sent.receipts[0]
    assert.equal(receipt.delivery, 'accepted')
    assert.equal(receipt.status, 'available', 'inbox preference is separate from delivery')
    assert.equal(receipt.channel_health.symptom, 'no-channel')
    assert.ok(Number.isFinite(Date.parse(receipt.channel_health.observed_at)))
    const shown = formatRecipientStatusSummary(sent.recipients, [], sent.receipts)
    assert.match(shown, /Accepted.*not delivered: recipient's MCP is not connected; the notification is held on the broker for up to 2h and delivered when it reconnects \(broker observed no-channel at /)
    assert.ok(shown.includes(receipt.channel_health.observed_at))
    assert.doesNotMatch(shown, /Notify queued/)
    const inbox = await request(ws, 2, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(inbox.messages[0].metadata.recipient_delivery[0].channel_health, receipt.channel_health)
    assert.equal((await roster()).status, 'awake')

    const sendThroughMcp = async message => {
      const result = await mcp.callTool({ name: 'chat', arguments: { to: 'recipient', message } })
      assert.ok(!result.isError, JSON.stringify(result))
      return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    }
    assert.match(await sendThroughMcp('awake receipt proof'), /not delivered: recipient's MCP is not connected; the notification is held on the broker/)

    const report = async (taskId, close = true) => {
      const summary = 'Fixture report for ' + taskId
      const args = { task_id: taskId, summary, close }
      const send = () => mcp.callTool({ name: 'report', arguments: args })
      const responses = taskId === 'awake-report' ? await Promise.all([send(), send()]) : [await send()]
      for (const res of responses) assert.ok(!res.isError, JSON.stringify(res))
      const db = new Database(dbPath, { readonly: true })
      try {
        const reportRow = db.prepare("SELECT metadata FROM events WHERE type = 'report' AND task_id = ?").get(taskId)
        const op = JSON.parse(reportRow.metadata).client_operation_id
        const events = () => db.prepare("SELECT id, type, metadata FROM events WHERE json_extract(metadata, '$.client_operation_id') = ? ORDER BY id").all(op)
        const before = events()
        const chat = before.find(row => row.type === 'chat')
        const delivered = chat ? JSON.parse(chat.metadata) : null
        const result = await request(ws, 'retry-' + taskId, 'report-close',
          { task_id: taskId, agent: 'fleet:sender', summary, close, operation_id: op })
        assert.deepEqual(events(), before, 'retry adds no report, chat or completion')
        assert.equal(result.chat_event_id, chat?.id ?? null)
        assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId).status, close ? 'done' : 'working')
        assert.deepEqual(before.map(row => row.type).sort(), ['report', ...(close ? ['task_done'] : []), ...(chat ? ['chat'] : [])].sort())
        const url = `https://127.0.0.1:${port}/api/diagnostics/control-plane-traces?trace_id=${encodeURIComponent(result.trace_id)}`
        const rows = (await getJson(url)).trace.events
        const published = rows.filter(row => row.operation === 'notify.publish').map(row => row.status)
        const unread = chat && db.prepare('SELECT read FROM recipients WHERE event_id = ? AND agent_id = ?').get(chat.id, 'fleet:recipient')
        t.diagnostic(`${taskId}: rows=${before.map(e => e.type)}, unread=${unread?.read === 0}, broker publications=${published.length}`)
        return { delivered, result, published }
      } finally { db.close() }
    }
    // Same absent reader, but a daemon-reported absent process. The sender
    // must see a pending wake, and must not wait for the wake RPC to finish.
    holdWake = true
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:recipient', alive: false })
    const hibernationDeadline = Date.now() + 15_000
    while ((await roster()).status !== 'hibernating' && Date.now() < hibernationDeadline) await sleep(50)
    assert.equal((await roster()).status, 'hibernating')
    const pending = await sendThroughMcp('hibernating receipt proof')
    assert.match(pending, /Recipient is hibernating; notification queued; automatic wake requested at .*daemon confirmation pending.*Delivery is pending/)
    assert.doesNotMatch(pending, /not delivered|wake started/)
    const pendingInbox = await request(ws, 4, 'my-task', { agent: 'fleet:recipient', peek: true })
    const pendingEntry = pendingInbox.messages.find(message => message.text === 'hibernating receipt proof').metadata.recipient_delivery[0]
    assert.equal(pendingEntry.delivery, 'accepted')
    assert.equal(pendingEntry.channel_health.symptom, 'no-channel')
    assert.match(pendingEntry.reason, /Recipient is hibernating.*Delivery is pending/)
    assert.equal(pendingEntry.wake_request.daemon_key, 'channel-health:test')
    assert.equal(pendingEntry.wake_request.daemon_connected, true)
    assert.ok(Number.isFinite(Date.parse(pendingEntry.wake_request.requested_at)))
    assert.ok(pending.includes(pendingEntry.wake_request.requested_at))
    await t.test('a hibernating delegator receives the ordinary pending notice for its completed task', async () => {
      const { delivered, published } = await report('sleep-report')
      assert.deepEqual(delivered.addressed_to, ['fleet:recipient'])
      const [entry] = delivered.recipient_delivery ?? []
      assert.equal(entry?.recipient, 'fleet:recipient', 'a report-close chat has a directed delivery receipt')
      assert.equal(entry.delivery, 'accepted')
      assert.equal(entry.channel_health.symptom, 'no-channel')
      assert.match(entry.reason, /hibernating.*Delivery is pending/)
      assert.equal(entry.wake_request.daemon_key, 'channel-health:test')
      assert.deepEqual(published, ['published'])
    })
    holdWake = false
    releaseWake({ ok: true, acted: true, action: 'wake', already_alive: false })
    daemon.socket.send({ type: 'process-liveness', agent_id: 'fleet:recipient', alive: true })

    // Positive control: a real reader pulls and acknowledges the notice. A new
    // observation clears the symptom without a chat or process lifecycle edit.
    const consumer = await jetstream(nc).consumers.get(NOTIFY_STREAM.msg, notifyDurable('fleet:recipient', 'msg'))
    messages = await consumer.consume({ max_messages: 4 })
    const observedNotices = []
    void (async () => {
      for await (const message of messages) {
        observedNotices.push(message.json())
        message.ack()
      }
    })()
    const recoveryDeadline = Date.now() + 15_000
    do {
      row = await roster()
      if (row.channel_health?.symptom === null) break
      await sleep(50)
    } while (Date.now() < recoveryDeadline)
    assert.equal(row.channel_health.symptom, null)
    assert.equal(row.status, 'awake')
    assert.doesNotMatch(await shownRoster(), /channel:/, 'healthy rows keep their existing table layout')
    const healthy = await request(ws, 3, 'chat', { from: 'fleet:sender', to: 'recipient', message: 'connected channel proof', _tempId: 'channel-health-present' })
    assert.equal(healthy.receipts[0].delivery, 'notified')
    assert.match(formatRecipientStatusSummary(healthy.recipients, [], healthy.receipts), /Notify queued/)
    await t.test('the awake delegator reads one notice for the existing report chat', async () => {
      const { delivered, result, published } = await report('awake-report')
      assert.deepEqual(delivered.addressed_to, ['fleet:recipient'])
      assert.deepEqual(delivered.recipient_delivery?.map(entry => [entry.recipient, entry.delivery]),
        [['fleet:recipient', 'notified']])
      assert.equal(delivered.wiretap_cc, undefined)
      const until = Date.now() + 5000
      while (!observedNotices.some(n => n.trace_id === result.trace_id) && Date.now() < until) await sleep(25)
      const observed = observedNotices.filter(n => n.trace_id === result.trace_id)
      assert.deepEqual(observed.map(n => [n.recipient, n.event_ids]), [['fleet:recipient', [result.chat_event_id]]])
      assert.deepEqual(published, ['published'])
      assert.ok(result.close_event_id < result.chat_event_id, 'task completion is durable before the notice')
      const inbox = await request(ws, 'report-inbox', 'my-task', { agent: 'fleet:recipient', peek: true })
      assert.ok(inbox.messages.some(m => m.id === result.chat_event_id), 'notice acknowledgement leaves the report unread')
    })
    await t.test('progress reports and tasks without delegators send no close notice', async () => {
      const progress = await report('progress-report', false)
      assert.deepEqual(progress.delivered.addressed_to, ['fleet:recipient'])
      assert.equal(progress.delivered.recipient_delivery, undefined)
      assert.equal(progress.result.close_event_id, null)
      const { result, published } = await report('unassigned-report')
      assert.equal(result.chat_event_id, null)
      assert.deepEqual(progress.published, [])
      assert.deepEqual(published, [])
    })
    await t.test('choice chips close their task once and deliver the recorded answer to its author', async () => {
      const human = 'fleet:choice-reader'
      const author = 'fleet:recipient'
      const reader = await openFleetWs(port)
      try {
        await request(reader, 'register-reader', 'register', { agent_id: human, name: 'choice-reader', human: true })
        const options = [{ label: 'Proceed', command: 'go ahead' }, { label: 'Wait', command: 'Wait' }]
        const sections = [1, 2, 3].map(sectionIndex => ({ sectionIndex, title: 'Next step', options }))
        const chat = { from: author, to: human, message: 'Next step', choiceSections: sections, _tempId: 'three-choices' }
        const original = await request(ws, 'offer', 'chat', chat)
        assert.deepEqual((await request(ws, 'retry-offer', 'chat', chat)).event_ids, original.event_ids)
        const inbox = () => request(reader, crypto.randomUUID(), 'my-task', { agent: human })
        const rows = (await inbox()).tasks
        const chips = choiceTaskChips(rows, human)
        assert.equal(chips.length, 6)
        assert.equal(choiceTaskChips(rows, author).length, 0)
        assert.ok(chips.every(chip => chip.from === author && chip.messageId === original.event_ids[0]))
        const [first, second, third] = rows.sort((a, b) => a.metadata.choice.sectionIndex - b.metadata.choice.sectionIndex)
        const answer = (socket, task, choiceAnswer) => request(socket, crypto.randomUUID(), 'report-close', {
          agent: human, task_id: task.id, close: true, choiceAnswer, operation_id: crypto.randomUUID(),
        })
        await assert.rejects(answer(ws, first, { optionIndex: 0 }))
        const selected = chips.find(chip => chip.taskId === first.id)
        const results = await Promise.all([0, 1].map(offset => answer(reader, first, { optionIndex: selected.optionIndex + offset })))
        assert.deepEqual(results[0], results[1])
        const result = results[0]
        assert.equal(result.answer.text, options[result.answer.optionIndex].command)
        assert.deepEqual(await answer(reader, first, { text: 'Later' }), result)
        const until = Date.now() + 5000
        while (!observedNotices.some(n => n.event_ids?.includes(result.chat_event_id)) && Date.now() < until) await sleep(25)
        assert.deepEqual(observedNotices.filter(n => n.event_ids?.includes(result.chat_event_id)).map(n => n.recipient), [author])
        const db = new Database(dbPath, { readonly: true })
        try {
          const task = db.prepare('SELECT status, metadata FROM tasks WHERE id = ?').get(first.id)
          assert.equal(task.status, 'done')
          assert.deepEqual(JSON.parse(task.metadata).choice.answer, result.answer)
          assert.deepEqual(db.prepare('SELECT type FROM events WHERE task_id = ? ORDER BY id').all(first.id).map(e => e.type),
            ['delegate', 'report', 'task_done'])
          assert.ok(db.prepare('SELECT text FROM events WHERE id = ?').get(result.chat_event_id).text.endsWith(result.answer.text))
        } finally { db.close() }
        await request(reader, 'normal-chat', 'chat', { from: human, to: author, message: 'Unscoped reply' })
        assert.equal(choiceTaskChips((await inbox()).tasks, human).length, 4)
        await request(reader, 'other-close', 'task-done', { agent: human, task_id: second.id, skip_qa: true })
        assert.deepEqual(choiceTaskChips((await inbox()).tasks, human).map(c => c.taskId), [third.id, third.id])
        await assert.rejects(answer(reader, second, { optionIndex: 0 }))
        assert.deepEqual((await answer(reader, third, { text: 'Another answer' })).answer, { text: 'Another answer' })
        assert.equal(choiceTaskChips((await inbox()).tasks, human).length, 0)
      } finally { reader.close() }
    })
    const truth = await getJson(`https://127.0.0.1:${port}/api/fleet-roster-truth?filter=recipient`)
    const recipientTruth = truth.agents.find(agent => agent.id === 'fleet:recipient')
    assert.equal(recipientTruth.channel_health.symptom, null)
    assert.equal(recipientTruth.status, 'awake')
    const reported = daemon.rpcs.find(rpc => rpc.op === 'notification-symptom')
    assert.equal(reported?.params.symptom, 'no-channel')
    assert.equal(reported.params.observed_at, receipt.channel_health.observed_at)
    assert.ok(daemon.rpcs.every(rpc => !['restart', 'kill-session', 'hibernate'].includes(rpc.op)))

    broker.stop()
    row = await roster()
    assert.equal(row.channel_health.symptom, 'unknown', 'broker loss is not a recipient channel verdict')
    assert.equal(row.status, 'awake')
    assert.ok(row.channel_health.reason)
    assert.match(await shownRoster(), /channel: unknown/)
  } finally {
    releaseWake({ ok: true })
    await mcp?.close()
    messages?.stop()
    await nc?.close()
    ws?.close()
    await daemon?.close()
    if (child.exitCode == null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('exit', resolve))
    }
    broker.stop()
  }
})

// Generous, and not tuned. `TLDA_WAKE_MCP_ACK_DEADLINE_MS` used to shorten the
// server's ack deadline to 50ms so these finished quickly; the deadline is
// configuration now and there is no environment override, so a test that waits
// for a timeout to fire waits the real 5s. This bounds a hang, it does not
// measure anything, so it only has to exceed the deadline by enough that a
// loaded box cannot turn a pass into a failure.
const WAKE_STATUS_CEILING_MS = 30_000

async function waitForWakeStatuses(port, traceId, operations, expectedCount = 1, timeoutMs = WAKE_STATUS_CEILING_MS) {
  const deadline = Date.now() + timeoutMs
  let statuses = []
  while (Date.now() < deadline) {
    const traces = await getJson(`https://127.0.0.1:${port}/api/diagnostics/control-plane-traces?trace_id=${encodeURIComponent(traceId)}`)
    statuses = traces.trace.events
      .filter(entry => operations.includes(entry.operation))
      .map(entry => `${entry.operation}:${entry.status}`)
    if (statuses.length >= expectedCount) return statuses
    await sleep(25)
  }
  return statuses
}

test('the inbox delivery projection returns and acknowledges direct chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-inbox-delivery-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const delivered = await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:skip',
      to: 'fleet:recipient',
      text: 'delivery proof',
      metadata: { priority: 'urgent' },
      unread: true,
    }, { notify: false })
    await store.insertEventRecord({
      type: 'chat',
      from: 'fleet:skip',
      to: 'fleet:recipient',
      text: 'already handled',
      unread: false,
    }, { notify: false })

    assert.equal(store.getInboxDeliveryCount('fleet:recipient'), 1)
    const rows = store.getInboxDeliveriesLimited('fleet:recipient', 50)
    assert.deepEqual(rows.map(row => row.id), [Number(delivered.id)])
    assert.equal(rows[0].text, 'delivery proof')

    assert.deepEqual(store.markEventsRead('fleet:recipient', [delivered.id]), [Number(delivered.id)])
    assert.equal(store.getInboxDeliveryCount('fleet:recipient'), 0)
    assert.deepEqual(store.getInboxDeliveriesLimited('fleet:recipient', 50), [])
  } finally {
    await store.close()
    removeTempDir(dir)
  }
})

test('all inbox formatting includes a delivered user message', async () => {
  const message = await resolveInboxMessage({
    id: 42,
    type: 'chat',
    from: 'fleet:skip',
    to: 'fleet:recipient',
    text: 'visible in all',
    metadata: {},
  }, {
    resolveChipTokens: async text => ({ text, images: [] }),
    resolveTheoremRefs: text => text,
    resolveImages: async text => ({ text, images: [] }),
  })

  const rendered = formatInboxText({
    mode: 'all',
    task: null,
    tasks: [],
    messages: [message],
    counts: { messages: 1 },
  })
  assert.match(rendered, /ALL ACTIVE INBOX/)
  assert.match(rendered, /visible in all/)
  assert.match(rendered, /fleet:skip/)
})

test('MCP inbox injects markdown image content instead of a not-pre-materialized URL placeholder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-inbox-image-'))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')
  const resolveImages = text => resolveMarkdownImagesForMcp(text, {
    tmpDir: dir,
    now: () => 1234,
    fetcher: async () => new Response(png, {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
    }),
  })

  try {
    const message = await resolveInboxMessage({
      id: 44,
      type: 'chat',
      from: 'fleet:skip',
      to: 'fleet:recipient',
      text: 'see this ![screenshot](https://example.test/screenshot.png)',
      metadata: {},
    }, {
      resolveChipTokens: async text => ({ text, images: [] }),
      resolveTheoremRefs: text => text,
      resolveImages,
    })

    const rendered = formatInboxText({
      mode: 'all',
      task: null,
      tasks: [],
      messages: [message],
      counts: { messages: 1 },
    })
    const content = formatInboxContent({ text: rendered, messages: [message] })

    assert.doesNotMatch(content[0].text, /not pre-materialized/)
    assert.match(content[0].text, /image attached: screenshot/)
    assert.equal(content[1].type, 'image')
    assert.equal(content[1].mimeType, 'image/png')
    assert.equal(content[1].data, png.toString('base64'))
  } finally {
    removeTempDir(dir)
  }
})

test('MCP inbox reports the exact markdown image pre-materialization failure', async () => {
  const message = await resolveInboxMessage({
    id: 45,
    type: 'chat',
    from: 'fleet:skip',
    to: 'fleet:recipient',
    text: 'broken ![screenshot](https://example.test/screenshot.png)',
    metadata: {},
  }, {
    resolveChipTokens: async text => ({ text, images: [] }),
    resolveTheoremRefs: text => text,
    resolveImages: text => resolveMarkdownImagesForMcp(text, {
      fetcher: async () => new Response('nope', { status: 503 }),
    }),
  })

  assert.match(message.line, /image: screenshot not pre-materialized: HTTP 503/)
  const content = formatInboxContent({ text: message.line, messages: [message] })
  assert.equal(content.length, 1)
})

test('my-task delivers unread messages and ack-inbox clears only returned ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-inbox-ws-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const delivered = await store.insertEventRecord({
    type: 'chat',
    from: 'fleet:skip',
    to: 'fleet:recipient',
    text: 'websocket delivery proof',
    unread: true,
  }, { notify: false })
  await store.close()

  const port = await unusedPort()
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
  try {
    await waitForServer(child)
    const ws = await openFleetWs(port)
    const before = await request(ws, 1, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(before.messages.map(message => message.id), [Number(delivered.id)])
    assert.equal(before.counts.messages, 1)

    const ack = await request(ws, 2, 'ack-inbox', {
      agent: 'fleet:recipient',
      event_ids: [delivered.id],
    })
    assert.deepEqual(ack.event_ids, [Number(delivered.id)])

    const after = await request(ws, 3, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(after.messages, [])
    assert.equal(after.counts.messages, 0)
    ws.close()
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
})

test('timer fire crosses the server wake wire', NEED_NATS, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-timer-wake-wire-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:recipient', friendly_name: 'recipient', labels: [], registered_at: now, last_seen: now })
  await store.close()

  const broker = await startTestBroker(dir)
  const port = await unusedPort()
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
      ...broker.serverEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    await waitForServer(child)
    const ws = await openFleetWs(port)
    const timer = await request(ws, 1, 'timer-set', {
      agent: 'fleet:sender',
      to: 'recipient',
      message: 'wire proof timer',
      fire_at: new Date(Date.now() + 60_000).toISOString(),
      trace_id: 'timer-wake-wire-proof',
    })
    assert.equal(timer.ok, true)

    const fired = await request(ws, 2, 'timer-fire', {
      event_id: timer.id,
      message: 'wire proof timer',
    })
    assert.equal(fired.ok, true)
    assert.equal(fired.to, 'fleet:recipient')
    // Notified is the broker's acknowledgment of the published notice.
    assert.equal(fired.notified, true)

    // Nobody reads the recipient's notifications, so the server reports
    // no-channel for its daemon to remedy; it has no daemon route, so the
    // report stops there and nothing is woken. The route result is recorded
    // before requestWake concludes its symptom report.
    const wakeStatuses = await waitForWakeStatuses(port, 'timer-wake-wire-proof', ['wake.request', 'notification.symptom'], 2)
    assert.deepEqual(wakeStatuses, [
      'notification.symptom:no-daemon-route',
      'wake.request:symptom-reported',
    ])
    const inbox = await request(ws, 3, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(inbox.messages.map(message => message.id), [Number(timer.id)])
    ws.close()
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    broker.stop()
    removeTempDir(dir)
  }
})

test('chat reply names a resolved recipient with no direct subscription', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-inbox-no-direct-subscription-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({ id: 'fleet:recipient', friendly_name: 'recipient', labels: [], registered_at: now, last_seen: now })
  store.setAgentDaemonRoute('fleet:recipient', 'mini:testing')
  await store.close()

  const port = await unusedPort()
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
  try {
    await waitForServer(child)
    const ws = await openFleetWs(port)
    const sent = await request(ws, 1, 'chat', {
      from: 'fleet:sender',
      to: 'recipient',
      message: 'delivery without a direct subscription',
      _tempId: 'no-direct-subscription-proof',
    })

    assert.equal(sent.ok, true)
    assert.deepEqual(sent.recipients, ['fleet:recipient'])
    assert.deepEqual(sent.receipts, [{
      recipient: 'fleet:recipient',
      status: 'available',
      tag: null,
      priority: 'normal',
      delivery: 'no_direct_subscription',
      deliveryChannel: 'channel',
      wokeRecipient: 'no',
      notifyBy: null,
      recipientDead: false,
      reason: 'no matching direct subscription',
    }])

    const inbox = await request(ws, 2, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(inbox.messages.map(message => message.id), sent.event_ids)
    assert.equal(inbox.messages[0].metadata.recipient_delivery[0].delivery, 'no_direct_subscription')
    assert.equal(inbox.messages[0].metadata.recipient_delivery[0].reason, 'no matching direct subscription')
    ws.close()
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
})

test('chat to a pending shell is accepted without reporting delivery or wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-inbox-shell-accepted-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', labels: [], registered_at: now, last_seen: now })
  await store.upsertAgent({
    id: 'fleet:recipient',
    friendly_name: 'recipient',
    labels: [],
    registered_at: now,
    last_seen: now,
    metadata: { shell: true },
  })
  await store.ensureSubscription({
    owner: 'fleet:recipient',
    query: 'to:me',
    notificationPolicy: 'immediate',
  })
  await store.close()

  const port = await unusedPort()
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
  try {
    await waitForServer(child)
    const ws = await openFleetWs(port)
    const sent = await request(ws, 1, 'chat', {
      from: 'fleet:sender',
      to: 'recipient',
      message: 'accepted-only shell delivery proof',
      metadata: { trace_id: 'shell-accepted-no-wake-proof' },
      _tempId: 'shell-accepted-no-wake-proof',
    })

    assert.equal(sent.ok, true)
    assert.deepEqual(sent.recipients, ['fleet:recipient'])
    assert.deepEqual(sent.receipts, [{
      recipient: 'fleet:recipient',
      status: 'available',
      tag: null,
      priority: 'normal',
      delivery: 'accepted',
      deliveryChannel: 'channel',
      wokeRecipient: 'no',
      notifyBy: null,
      recipientDead: false,
      reason: 'recipient is a pending shell',
    }])

    const inbox = await request(ws, 2, 'my-task', { agent: 'fleet:recipient', peek: true })
    assert.deepEqual(inbox.messages.map(message => message.id), sent.event_ids)
    assert.equal(inbox.messages[0].metadata.recipient_delivery[0].delivery, 'accepted')
    assert.equal(inbox.messages[0].metadata.recipient_delivery[0].reason, 'recipient is a pending shell')

    await sleep(100)
    const traces = await getJson(`https://127.0.0.1:${port}/api/diagnostics/control-plane-traces?trace_id=shell-accepted-no-wake-proof`)
    assert.deepEqual(
      traces.trace.events.filter(entry => entry.operation.startsWith('wake.')).map(entry => `${entry.operation}:${entry.status}`),
      []
    )
    ws.close()
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
})

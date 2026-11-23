// A `thread({message_id})` call that succeeded must not draw as a failure.
//
// The thread card redraws a recorded thread call by replaying it: the activity
// row becomes a descriptor, the descriptor becomes the `fleet-search` request
// the call made. A call that named only a message id reached that step with no
// agent, task or filter, and the request builder threw "thread call names no
// agent, task, or filter", which the card shows beside "Retry". Every one of
// these calls had completed.
//
// The data is real: every completed `thread({message_id})` call recorded by 15
// agents (Claude, Codex and AGY sessions) over three days, read back with
// `thread(..., types: ["activity"])`. See the file's own `source` field.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../shared/fleet-transport.mjs'

import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { semanticOperationDescriptor } from '../src/fleet/activity-render.mjs'
import { threadSearchRequests } from '../src/fleet/thread-search-request.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'
import { removeTempDir } from '../server/lib/test-support/remove-temp-dir.mjs'

const ROOT = join(import.meta.dirname, '..')
const captured = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/thread-message-id-activity.json'), 'utf8'))

// What ThreadChatOperationView.load does before it sends anything: the row's
// descriptor, then the requests. A message id read names no task, so the card's
// task lookup does not run for it.
function cardRequests(event) {
  const row = convertChatEvent(event)
  const descriptor = semanticOperationDescriptor(row._toolName, row._toolInput, row._toolArg, row.timestamp, row.from)
  assert.equal(descriptor?.kind, 'thread', `activity#${event.id} is drawn as a thread card`)
  return threadSearchRequests(descriptor, descriptor.view.agent ? String(descriptor.view.agent) : null, 'document')
}

test('every recorded, completed thread({message_id}) call replays as the read of that message', () => {
  const harnesses = new Set(captured.events.map(event => event.harness))
  assert.deepEqual([...harnesses].sort(), ['agy', 'claude', 'codex'])
  assert.equal(captured.events.length, 138)
  const failed = []
  for (const event of captured.events) {
    assert.equal(event.metadata.status, 'completed')
    let requests
    try {
      requests = cardRequests(event)
    } catch (err) {
      failed.push(`activity#${event.id} (${event.harness}): ${err.message}`)
      continue
    }
    assert.equal(requests.length, 1, `activity#${event.id}`)
    assert.equal(requests[0].filters.filterExpression, `id:${event.metadata.input.message_id}`, `activity#${event.id}`)
  }
  assert.deepEqual(failed, [], `${failed.length} completed calls draw as failed:\n${failed.join('\n')}`)
})

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

// Opens the fleet socket through the sealed transport library and returns a
// request function that resolves with each reply's result.
async function openFleetWire(port) {
  const pending = new Map()
  let resolveOpen, rejectOpen
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject })
  const wire = new ResilientWS({
    url: () => `ws://127.0.0.1:${port}/ws/fleet`,
    label: 'thread-card-message-id-test',
    connectAttemptTimeoutMs: 5000,
    onOpen: () => resolveOpen(),
    onMessage: message => pending.get(message.id)?.resolve(message),
    onClose: reason => {
      rejectOpen(new Error(`fleet wire closed: ${reason}`))
      rejectWsRequests(pending, request => new Error(`fleet wire closed during ${request.type}: ${reason}`))
    },
  })
  wire.connect()
  await opened
  const request = async (type, payload) => {
    const id = randomUUID()
    const message = await startWsRequest({ pending, id, type, deadlineMs: 60_000, send: () => wire.send({ id, type, ...payload }) })
    if (message.error) throw new Error(message.error?.message || message.error)
    return message.result
  }
  return { request, close: () => wire.close() }
}

// Skip's case: app-pm-jr's thread({message_id: 10675745}), activity#10675751.
// The server holds the message it read and two neighbours between the same
// parties; the card's request must come back with that message and only it.
test('the card request for Skip\'s recorded case returns the message the call read, from the server', async () => {
  const event = captured.events.find(e => e.id === 10675751)
  assert.equal(event.metadata.input.message_id, captured.readMessage.id)
  const [request] = cardRequests(event)

  const dir = mkdtempSync(join(tmpdir(), 'tlda-thread-message-id-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const m = captured.readMessage
  await store.upsertAgent({ id: m.from, friendly_name: 'skip', registered_at: '2026-01-01T00:00:00.000Z', metadata: {} })
  await store.upsertAgent({ id: m.to, friendly_name: 'app-pm-jr', registered_at: '2026-01-01T00:00:00.000Z', metadata: {} })
  const insert = store.db.prepare("INSERT INTO events (id, type, timestamp, from_id, text) VALUES (?, 'chat', ?, ?, ?)")
  const recipient = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)')
  for (const [id, timestamp, text] of [
    [m.id - 1, '2026-11-23T08:30:00.000Z', 'the message before'],
    [m.id, m.timestamp, m.text],
    [m.id + 1, '2026-11-23T08:30:40.000Z', 'the message after'],
  ]) {
    insert.run(id, timestamp, m.from, text)
    recipient.run(id, m.to, timestamp)
  }
  await store.close()
  // The server's own configuration, made the way `tlda config init` makes it,
  // so the test reads no machine's ~/.config/tlda. It holds no TLS pair, so the
  // server speaks plain ws.
  const configDir = join(dir, 'config')
  execFileSync(process.execPath, ['-e', "import('./shared/config.mjs').then(m => m.initConfig())"], {
    cwd: ROOT, env: { ...process.env, TLDA_CONFIG_DIR: configDir },
  })

  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TLDA_CONFIG_DIR: configDir,
      HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let wire
  try {
    await waitForServer(child)
    wire = await openFleetWire(port)
    // The payload searchFleet builds from these filters (src/fleet-data-adapter.ts).
    const { filters } = request
    const result = await wire.request('fleet-search', {
      query: request.query, limit: request.limit, me: filters.me,
      filterExpression: filters.filterExpression, eventOnly: filters.eventOnly, historyOnly: filters.historyOnly,
      currentProject: filters.currentProject,
    })
    assert.deepEqual((result?.results || []).map(row => Number(row.id)), [m.id])
    assert.deepEqual(result.unresolvedNames || [], [])
  } finally {
    wire?.close()
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
})

// `type:` as the kind of result, over a real socket against a real server.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { buildFleetSearchFilters, parseSearchQuery, resultKindFilter, SEARCH_RESULT_KINDS } from '../../shared/fleet-search-query.mjs'
import { parseMessageFilter } from '../../shared/fleet-labels.mjs'
import { FleetStore } from './fleet-store.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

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

function request(ws, id, type, payload) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      ws.off('message', onMessage)
      if (message.error) reject(new Error(message.error)); else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...payload }))
  })
}

function insertEvent(store, { timestamp, from, to, text }) {
  const info = store.db.prepare(
    "INSERT INTO events (type, timestamp, from_id, text) VALUES ('chat', ?, ?, ?)",
  ).run(timestamp, from, text)
  for (const agentId of (Array.isArray(to) ? to : [to]).filter(Boolean)) {
    store.db.prepare(
      'INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)',
    ).run(info.lastInsertRowid, agentId, timestamp)
  }
}

function insertSessionEntry(store, { agentId, timestamp, text }) {
  store.db.prepare(
    'INSERT INTO session_entries (agent_id, session_id, role, timestamp, text) VALUES (?, ?, ?, ?, ?)',
  ).run(agentId, `session-${agentId}`, 'assistant', timestamp, text)
}

// The spawned server serves TLS iff it can READ a cert pair — the
// TLDA_TLS_CERT/KEY env pair or ~/.config/tlda/localhost+2*.pem — and plain
// HTTP otherwise (see the TLS setup in unified-server). The socket scheme
// must agree with that decision: a wss:// client against a plain-HTTP
// server dies in EPROTO, which is what a hardcoded scheme does on a box
// with no pair.
function serverUsesTls() {
  try {
    readFileSync(process.env.TLDA_TLS_CERT || join(homedir(), '.config/tlda/localhost+2.pem'))
    readFileSync(process.env.TLDA_TLS_KEY || join(homedir(), '.config/tlda/localhost+2-key.pem'))
    return true
  } catch {
    return false
  }
}

async function withServer(fn, seedFn = seed) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-result-kind-wire-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  await seedFn(store)
  await store.close()
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let ws
  try {
    await waitForServer(child)
    const scheme = serverUsesTls() ? 'wss' : 'ws'
    ws = new WebSocket(`${scheme}://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    await fn(ws)
  } finally {
    ws?.close()
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
}


// `type:` names the kind of result. A task is the events that record it,
// answered one row per task; it used to be compared with an event's own type,
// which is never `task`, and answered with nothing.
async function seed(store) {
  await store.upsertAgent({ id: 'fleet:boss', friendly_name: 'boss', registered_at: '2026-09-20T00:00:00.000Z' })
  await store.upsertAgent({ id: 'fleet:worker', friendly_name: 'worker', registered_at: '2026-09-20T00:00:00.000Z' })
  store.db.prepare("DELETE FROM events WHERE type = 'register'").run()
  const insert = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text, task_id) VALUES (?, ?, ?, ?, ?)')
  const receive = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 0)')
  const row = (type, ts, from, to, text, task) => {
    const id = insert.run(type, ts, from, text, task).lastInsertRowid
    receive.run(id, to, ts)
  }
  row('delegate', '2026-09-21T01:00:00.000Z', 'fleet:boss', 'fleet:worker', 'build the widget', 'task:one')
  row('report', '2026-09-21T02:00:00.000Z', 'fleet:worker', 'fleet:boss', 'widget built', 'task:one')
  row('delegate', '2026-09-21T03:00:00.000Z', 'fleet:boss', 'fleet:worker', 'paint the widget', 'task:two')
  row('chat', '2026-09-21T04:00:00.000Z', 'fleet:boss', 'fleet:worker', 'widget chatter', null)
}

const PAGE = { me: 'fleet:boss', limit: 50 }

test('`type:task` answers one row per task, from task events only', async () => {
  await withServer(async ws => {
    const parsed = parseSearchQuery('type:task', { autoConjoin: true })
    const result = await request(ws, 'k1', 'fleet-search', { ...PAGE, ...buildFleetSearchFilters(parsed.filters), query: parsed.query, historyOnly: true })
    assert.deepEqual(result.results.map(row => row.task_id).sort(), ['task:one', 'task:two'])
    assert.ok(result.results.every(row => row.type !== 'chat'))
  })
})

test('`type:task` with text and a sender narrows the tasks', async () => {
  await withServer(async ws => {
    const parsed = parseSearchQuery('widget type:task from:worker', { autoConjoin: true })
    const result = await request(ws, 'k2', 'fleet-search', { ...PAGE, ...buildFleetSearchFilters(parsed.filters), query: parsed.query, historyOnly: !parsed.query })
    assert.deepEqual(result.results.map(row => row.text), ['widget built'])
  })
})

test('CONTROL: `type:chat` is still the chat event type', async () => {
  await withServer(async ws => {
    const parsed = parseSearchQuery('type:chat widget', { autoConjoin: true })
    const result = await request(ws, 'k4', 'fleet-search', { ...PAGE, ...buildFleetSearchFilters(parsed.filters), query: parsed.query })
    assert.deepEqual(result.results.filter(row => row.source === 'fleet').map(row => row.text), ['widget chatter'])
  })
})

test('bare `type:task` walks idx_events_type per type (no idx_events_type_id scan) and fills a full page across noisy tasks', async () => {
  await withServer(async ws => {
    const parsed = parseSearchQuery('type:task', { autoConjoin: true })
    const result = await request(ws, 'k5', 'fleet-search', {
      me: 'fleet:boss',
      limit: 5,
      ...buildFleetSearchFilters(parsed.filters),
      query: parsed.query,
      historyOnly: true,
    })
    assert.equal(result.results.length, 5, 'deduplication must refill to a full page of distinct tasks')
    assert.deepEqual(result.results.map(r => r.task_id), ['task:noisy', 'task:older-5', 'task:older-4', 'task:older-3', 'task:older-2'])
  }, async store => {
    await store.upsertAgent({ id: 'fleet:boss', friendly_name: 'boss', registered_at: '2026-09-20T00:00:00.000Z' })
    await store.upsertAgent({ id: 'fleet:worker', friendly_name: 'worker', registered_at: '2026-09-20T00:00:00.000Z' })
    store.db.prepare("DELETE FROM events WHERE type = 'register'").run()
    const insert = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text, task_id) VALUES (?, ?, ?, ?, ?)')
    for (let i = 1; i <= 5; i++) {
      insert.run('delegate', `2026-09-21T01:0${i}:00.000Z`, 'fleet:boss', `older task ${i}`, `task:older-${i}`)
    }
    // 250 updates on one newer task — wider than the initial 200-row history
    // window, so post-LIMIT deduplication without refill would return 1 task
    // instead of the requested 5 and suppress `morePossible`.
    for (let i = 1; i <= 250; i++) {
      const mm = String(Math.floor(i / 60)).padStart(2, '0')
      const ss = String(i % 60).padStart(2, '0')
      insert.run('task_update', `2026-09-21T02:${mm}:${ss}.000Z`, 'fleet:worker', `noisy update ${i}`, 'task:noisy')
    }

    const plans = []
    const origPrepare = store.db.prepare.bind(store.db)
    store.db.prepare = (sql) => {
      const stmt = origPrepare(sql)
      if (!String(sql).includes('FROM events e')) return stmt
      const origAll = stmt.all.bind(stmt)
      stmt.all = (...params) => {
        plans.push(...origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail))
        return origAll(...params)
      }
      return stmt
    }
    try {
      const ast = resultKindFilter(parseMessageFilter('type:task'))
      const direct = store.searchAll('', {
        limit: 5,
        types: SEARCH_RESULT_KINDS.task,
        historyOnly: true,
        eventOnly: true,
        distinctTask: true,
        messageFilterAst: ast,
      })
      assert.ok(plans.some(d => d.includes('idx_events_type (type=?)')), `expected idx_events_type walk, got:\n${plans.join('\n')}`)
      assert.equal(plans.some(d => d.includes('idx_events_type_id')), false, `must not use idx_events_type_id:\n${plans.join('\n')}`)
      assert.equal(direct.length, 5)
      assert.deepEqual(direct.map(r => r.task_id), ['task:noisy', 'task:older-5', 'task:older-4', 'task:older-3', 'task:older-2'])
    } finally {
      store.db.prepare = origPrepare
    }
  })
})

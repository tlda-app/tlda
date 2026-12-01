import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { buildFleetSearchFilters, parseSearchQuery } from '../../shared/fleet-search-query.mjs'
import { FleetStore } from './fleet-store.mjs'

// A name binds lexically: it selects whoever held it when each message was
// sent, and an agent upserted without `registered_at` holds its name from the
// moment of the upsert. These fixtures date their messages in August 2026, so
// the names have to have been held since before then, or every name term
// selects nobody at the fixture's timestamps.
const REGISTERED_AT = '2026-08-01T00:00:00.000Z'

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

function insertEvent(store, { type, timestamp, from = null, to, text, agentId = null, metadata = null }) {
  const event = store.db.prepare(`
    INSERT INTO events (type, timestamp, from_id, text, agent_id, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(type, timestamp, from, text, agentId, metadata ? JSON.stringify(metadata) : null)
  for (const recipient of (Array.isArray(to) ? to : [to]).filter(Boolean)) {
    store.db.prepare(`
      INSERT INTO recipients (event_id, agent_id, timestamp, read)
      VALUES (?, ?, ?, 0)
    `).run(event.lastInsertRowid, recipient, timestamp)
  }
}

async function searchWire(port, rawQuery, { limit = 50, as = {}, me = 'fleet:caller' } = {}) {
  const parsed = parseSearchQuery(rawQuery)
  const filters = buildFleetSearchFilters(parsed.filters)
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  try {
    const result = new Promise((resolve, reject) => {
      ws.on('message', raw => {
        const message = JSON.parse(String(raw))
        if (message.id !== 1) return
        if (message.error) reject(new Error(message.error))
        else resolve(message.result)
      })
    })
    ws.send(JSON.stringify({
      id: 1,
      type: 'fleet-search',
      query: parsed.query,
      ...filters,
      filterExpression: filters.filterExpression,
      limit,
      me,
      // `as` is how the caller says which VIEW it is. `search` sends nothing
      // extra; `thread` sends historyOnly/eventOnly. Skip's rule is that the
      // two are renderings of one query, so the difference has to stop at
      // presentation — which is only checkable by sending both.
      ...as,
    }))
    return await result
  } finally {
    ws.close()
  }
}

test('agent-only search returns resolved agent identities before conversation rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-agent-search-results-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    await store.upsertAgent({ id: 'fleet:chief', friendly_name: 'chiefsoso', labels: ['project:randomization-synth'], dead: false, registered_at: REGISTERED_AT })
    await store.upsertAgent({ id: 'fleet:caller', friendly_name: 'caller', dead: false, human: true, registered_at: REGISTERED_AT })
    await store.upsertAgent({ id: 'fleet:retired', friendly_name: 'retired', dead: true, registered_at: REGISTERED_AT })
    // Same seen-minute: activity orders chief ahead of caller, even though
    // caller was seen later. The retired identity must stay absent.
    store.db.prepare('UPDATE agents SET last_seen = ?, last_active = ? WHERE id = ?')
      .run('2026-08-14T12:00:00.000Z', '2026-08-14T11:00:00.000Z', 'fleet:chief')
    store.db.prepare('UPDATE agents SET last_seen = ?, last_active = ? WHERE id = ?')
      .run('2026-08-14T12:00:30.000Z', '2026-08-14T10:00:00.000Z', 'fleet:caller')
    insertEvent(store, {
      type: 'chat',
      timestamp: '2026-08-14T10:00:00.000Z',
      from: 'fleet:chief',
      to: 'fleet:caller',
      text: 'chief history',
    })
    insertEvent(store, {
      type: 'chat',
      timestamp: '2026-08-14T10:01:00.000Z',
      from: 'fleet:caller',
      to: 'fleet:chief',
      text: 'caller history',
    })
  } finally {
    store.close()
  }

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
    const bare = await searchWire(port, 'type:agent')
    // Startup can also seed configured identities. Compare these two known
    // members in roster order without assuming they are the entire roster.
    const seeded = bare.results.filter(row => ['fleet:chief', 'fleet:caller', 'fleet:retired'].includes(row.agentId))
    assert.deepEqual(seeded.map(row => row.agentId), ['fleet:chief', 'fleet:caller'])
    assert.ok(bare.results.every(row => row.type === 'project_agent' && row.status.dead === false))
    assert.deepEqual(seeded.map(row => row.agentNameNow), ['chiefsoso', 'caller'])
    const bounded = await searchWire(port, 'type:agent', { limit: 2 })
    assert.equal(bounded.results.length, 2)
    assert.deepEqual(bounded.results.map(row => row.agentId), bare.results.slice(0, 2).map(row => row.agentId))
    const named = await searchWire(port, 'type:agent chiefsoso')
    assert.deepEqual(named.results.map(row => row.agentId), ['fleet:chief'])
    assert.ok(named.results.every(row => row.type === 'project_agent'))
    // Part of a name finds the agent: a prefix, a part after a hyphen or
    // inside the name, in any case (chat#10972548: `slate type:agent` found
    // nobody while `slate-lead-neon type:agent` found the agent).
    for (const [query, expected] of [
      ['type:agent chiefs', ['fleet:chief']],
      ['type:agent SOSO', ['fleet:chief']],
      ['type:agent ller', ['fleet:caller']],
    ]) {
      assert.deepEqual((await searchWire(port, query)).results.map(row => row.agentId), expected, query)
    }
    for (const query of [
      'type:agent nonexistent-agent',
      'from:nonexistent-agent & type:agent',
      'project:nonexistent-project & type:agent',
      'project:randomization-synth & type:agent caller',
    ]) {
      const unmatched = await searchWire(port, query)
      assert.deepEqual(unmatched.results, [], query)
    }
    for (const query of ['chiefsoso', 'agent:chiefsoso~1', 'agent:fleet:chief']) {
      const result = await searchWire(port, query)
      assert.equal(result.results[0].type, 'project_agent')
      assert.equal(result.results[0].agentId, 'fleet:chief')
    }
    const projectResult = await searchWire(port, 'project:randomization-synth & type:agent')
    assert.deepEqual(projectResult.results.map(row => row.agentId), ['fleet:chief'])
    for (const [query, expectedText] of [
      ['from:chiefsoso history', 'chief history'],
      ['to:chiefsoso history', 'caller history'],
    ]) {
      const result = await searchWire(port, query)
      assert.equal(result.results.some(row => row.type === 'project_agent'), false)
      assert.deepEqual(result.results.map(row => row.text), [expectedText])
    }
    // Filterless text searches in the Search box (`throwOnError: true`) must
    // never report ordinary non-agent words as `unresolvedNames` (chat#10504635),
    // while a filterless query containing a real agent name still surfaces its
    // `project_agent` row alongside matching messages, and an explicit agent
    // filter naming nobody still reports `unresolvedNames`.
    const plainText = await searchWire(port, 'history')
    assert.deepEqual(plainText.unresolvedNames, [])
    assert.equal(plainText.results.some(row => row.type === 'project_agent'), false)
    assert.deepEqual(plainText.results.map(row => row.text).sort(), ['caller history', 'chief history'])

    const unmatchedPhrase = await searchWire(port, 'table of contents')
    assert.deepEqual(unmatchedPhrase.unresolvedNames, [])
    assert.deepEqual(unmatchedPhrase.results, [])

    const agentAndKeyword = await searchWire(port, 'chiefsoso history')
    assert.deepEqual(agentAndKeyword.unresolvedNames, [])
    assert.equal(agentAndKeyword.results[0]?.type, 'project_agent')
    assert.equal(agentAndKeyword.results[0]?.agentId, 'fleet:chief')
    assert.equal(agentAndKeyword.results[0]?.agent_id, 'fleet:chief')
    assert.ok(agentAndKeyword.results.some(row => row.text === 'chief history'))

    const explicitUnknown = await searchWire(port, 'from:nobody-at-all')
    assert.deepEqual(explicitUnknown.unresolvedNames, ['nobody-at-all'])
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A <> B search wire returns only messages actually sent between A and B', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-conversation-search-wire-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    for (const [id, friendlyName] of [
      ['fleet:chief', 'chiefsoso'],
      ['fleet:skip', 'skip'],
      ['fleet:worker', 'unrelated-worker'],
    ]) {
      await store.upsertAgent({ id, friendly_name: friendlyName, dead: false, human: id === 'fleet:skip', registered_at: REGISTERED_AT })
    }
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:00:00.000Z', from: 'fleet:chief', to: 'fleet:skip', text: 'chief to skip' })
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:01:00.000Z', from: 'fleet:skip', to: 'fleet:chief', text: 'skip to chief' })
    insertEvent(store, {
      type: 'report',
      timestamp: '2026-08-14T10:02:00.000Z',
      from: null,
      to: 'fleet:skip',
      agentId: 'fleet:chief',
      text: 'unrelated worker task report attributed to the task owner',
    })
  } finally {
    store.close()
  }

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
    const result = await searchWire(port, 'chiefsoso <> skip')
    assert.deepEqual(result.results.map(row => row.text).sort(), ['chief to skip', 'skip to chief'])
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

// What `thread` sends when the caller names no types (applyThreadTypeFilter).
const THREAD_DEFAULT = {
  historyOnly: true,
  eventOnly: true,
  eventTypes: ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity'],
  excludeToolActivity: true,
}

test('A <> B history includes each participant\'s terminal speech, not a third agent\'s', async () => {
  // Terminal speech is an `activity` row its author addresses to itself, which
  // is how the daemon writes it (buildDaemonActivityRecord: to = agent_id).
  // The directed halves of `<>` need the OTHER party as recipient, so before
  // `between` named terminal speech a thread read returned none of it.
  const dir = mkdtempSync(join(tmpdir(), 'tlda-conversation-terminal-speech-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    for (const [id, friendlyName] of [
      ['fleet:chief', 'chiefsoso'],
      ['fleet:skip', 'skip'],
      ['fleet:worker', 'unrelated-worker'],
    ]) {
      await store.upsertAgent({ id, friendly_name: friendlyName, dead: false, human: id === 'fleet:skip', registered_at: REGISTERED_AT })
    }
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:00:00.000Z', from: 'fleet:skip', to: 'fleet:chief', text: 'skip to chief' })
    insertEvent(store, { type: 'activity', timestamp: '2026-08-14T10:01:00.000Z', from: 'fleet:chief', to: 'fleet:chief', text: 'chief terminal prose', metadata: { tool: '_text' } })
    insertEvent(store, { type: 'activity', timestamp: '2026-08-14T10:02:00.000Z', from: 'fleet:chief', to: 'fleet:chief', text: 'Bash', metadata: { tool: 'Bash' } })
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:03:00.000Z', from: 'fleet:chief', to: 'fleet:skip', text: 'chief to skip' })
    insertEvent(store, { type: 'activity', timestamp: '2026-08-14T10:04:00.000Z', from: 'fleet:worker', to: 'fleet:worker', text: 'worker terminal prose', metadata: { tool: '_text' } })
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:05:00.000Z', from: 'fleet:worker', to: 'fleet:chief', text: 'worker to chief' })
  } finally {
    store.close()
  }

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
    const texts = (result) => result.results.map(row => row.text).sort()

    // thread(filter: "chiefsoso <> skip") with default types: the prose is
    // there, the tool call and the third agent are not.
    const pair = await searchWire(port, 'chiefsoso <> skip', { as: THREAD_DEFAULT })
    assert.deepEqual(texts(pair), ['chief terminal prose', 'chief to skip', 'skip to chief'])

    // thread(agent: "chiefsoso") read by Skip is `me <> chiefsoso`.
    const asAgent = await searchWire(port, 'me <> chiefsoso', { me: 'fleet:skip', as: THREAD_DEFAULT })
    assert.deepEqual(texts(asAgent), ['chief terminal prose', 'chief to skip', 'skip to chief'])

    // A small page still takes the newest rows of the pair, prose included.
    const page = await searchWire(port, 'chiefsoso <> skip', { limit: 2, as: THREAD_DEFAULT })
    assert.deepEqual(texts(page), ['chief terminal prose', 'chief to skip'])

    // types: ["activity"] brings the tool calls back.
    const activity = await searchWire(port, 'chiefsoso <> skip', { as: { historyOnly: true, eventOnly: true, eventType: 'activity' } })
    assert.deepEqual(texts(activity), ['Bash', 'chief terminal prose'])

    // types: ["chat"] is the addressed messages alone.
    const chat = await searchWire(port, 'chiefsoso <> skip', { as: { historyOnly: true, eventOnly: true, eventType: 'chat' } })
    assert.deepEqual(texts(chat), ['chief to skip', 'skip to chief'])
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a one-sided filter spends its limit on matching rows, not on the traffic around them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-search-limit-wire-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    for (const [id, friendlyName] of [
      ['fleet:chief', 'chiefsoso'],
      ['fleet:skip', 'skip'],
    ]) {
      await store.upsertAgent({ id, friendly_name: friendlyName, dead: false, human: id === 'fleet:skip', registered_at: REGISTERED_AT })
    }
    // Skip says one thing, then the agent answers thirty times. Every row here
    // involves Skip, so the id prefilter keeps all of them; only the first is
    // FROM him. Ask for ten and the newest ten are all replies — which is the
    // shape of the real failure: `search(query: "from:skip", since: "1d",
    // limit: 100)` came back with 75 rows out of one 28-minute conversation and
    // nothing he had said to anyone else that day.
    insertEvent(store, { type: 'chat', timestamp: '2026-08-14T10:00:00.000Z', from: 'fleet:skip', to: 'fleet:chief', text: 'the thing skip said' })
    for (let i = 1; i <= 30; i++) {
      insertEvent(store, {
        type: 'chat',
        timestamp: `2026-08-14T10:${String(i).padStart(2, '0')}:00.000Z`,
        from: 'fleet:chief',
        to: 'fleet:skip',
        text: `reply ${i}`,
      })
    }
    // `search` reads session transcript rows too and `thread` does not, so
    // these are what made the two views disagree: newer than the conversation,
    // owned by a participant, and discarded by the filter after the page had
    // already been spent on them. Measured live at limit 20, `me <>
    // chief-night` returned 1 of the 2 messages in it.
    const session = store.db.prepare(`
      INSERT INTO session_entries (agent_id, session_id, role, timestamp, text)
      VALUES (?, ?, ?, ?, ?)
    `)
    for (let i = 1; i <= 30; i++) {
      session.run('fleet:chief', 'session-1', 'assistant', `2026-08-14T11:${String(i).padStart(2, '0')}:00.000Z`, `transcript line ${i}`)
    }
  } finally {
    store.close()
  }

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
      TLDA_SLOWQUERY_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let requestLog = ''
  child.stderr.on('data', chunk => { requestLog += chunk })
  try {
    await waitForServer(child)
    requestLog = ''
    const result = await searchWire(port, 'from:skip', { limit: 10 })
    await new Promise(resolve => setTimeout(resolve, 100))
    const selectorQueries = (requestLog.match(/WITH matches AS/g) || []).length
    assert.ok(
      selectorQueries <= 2,
      `one annotated filter leaf reran its selector query ${selectorQueries} times while filtering ten rows`,
    )
    const texts = result.results.map(row => row.text)
    assert.ok(texts.includes('the thing skip said'), `page of 10 lost the one message from him: ${JSON.stringify(texts)}`)
    assert.deepEqual(texts.filter(t => t.startsWith('reply ')), [], 'replies are not from him and must not occupy the page')

    // "thread filter is supposed to be like another view on search results;
    // same query." One expression, one page size, the two views' parameters —
    // the same event ids or they have come apart again.
    const ids = (rows) => rows.map(row => row.id).sort((a, b) => a - b)
    const asSearch = await searchWire(port, 'me <> chiefsoso', { limit: 5, me: 'fleet:skip' })
    const asThread = await searchWire(port, 'me <> chiefsoso', {
      limit: 5,
      me: 'fleet:skip',
      as: { historyOnly: true, eventOnly: true },
    })
    assert.deepEqual(ids(asThread.results), ids(asSearch.results))
    assert.equal(asSearch.results.length, 5)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unwindowed dense text search with < limit recent hits returns the 7d page immediately with exact before continuation, and widens when 7d is empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-dense-auto-window-wire-'))
  const dbPath = join(dir, 'fleet.db')
  const nowMs = Date.now()
  const yearAgo = new Date(nowMs - 365 * 86400000).toISOString()
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    await store.upsertAgent({ id: 'fleet:skip', friendly_name: 'skip', dead: false, human: true, registered_at: yearAgo })
    await store.upsertAgent({ id: 'fleet:chief', friendly_name: 'chiefsoso', dead: false, registered_at: yearAgo })
    await store.upsertAgent({ id: 'fleet:older', friendly_name: 'archivist', dead: false, registered_at: yearAgo })

    // 25 hits from skip in the last 7 days (< limit 50), 8 hits 10 days ago,
    // and 3 hits 120 days ago.
    for (let i = 1; i <= 25; i++) {
      insertEvent(store, {
        type: 'chat',
        timestamp: new Date(nowMs - (2 * 86400000) + i * 1000).toISOString(),
        from: 'fleet:skip',
        to: 'fleet:chief',
        text: `read back recent hit ${i}`,
      })
    }
    for (let i = 1; i <= 8; i++) {
      insertEvent(store, {
        type: 'chat',
        timestamp: new Date(nowMs - (10 * 86400000) + i * 1000).toISOString(),
        from: 'fleet:skip',
        to: 'fleet:chief',
        text: `read back ten-day hit ${i}`,
      })
    }
    for (let i = 1; i <= 3; i++) {
      insertEvent(store, {
        type: 'chat',
        timestamp: new Date(nowMs - (120 * 86400000) + i * 1000).toISOString(),
        from: 'fleet:skip',
        to: 'fleet:chief',
        text: `read back ancient hit ${i}`,
      })
    }
    // `archivist` has 0 hits in the last 7d, 2 hits 30d ago (inside 90d), and
    // 1 hit 200d ago (beyond 90d + 90d = 180d, requiring the unbounded fallback).
    insertEvent(store, {
      type: 'chat',
      timestamp: new Date(nowMs - 30 * 86400000).toISOString(),
      from: 'fleet:older',
      to: 'fleet:chief',
      text: 'read back thirty-day archivist hit 1',
    })
    insertEvent(store, {
      type: 'chat',
      timestamp: new Date(nowMs - 31 * 86400000).toISOString(),
      from: 'fleet:older',
      to: 'fleet:chief',
      text: 'read back thirty-day archivist hit 2',
    })
    insertEvent(store, {
      type: 'chat',
      timestamp: new Date(nowMs - 200 * 86400000).toISOString(),
      from: 'fleet:older',
      to: 'fleet:chief',
      text: 'read back primordial archivist hit',
    })
  } finally {
    store.close()
  }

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
      TLDA_SEARCH_DENSE_TERM_PROBE: '5',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    await waitForServer(child)

    // 1. Unwindowed `read back & from:skip` at limit 50 stops at the 7d window
    //    (25 rows < 50) and returns `morePossible: true` + `nextBefore` over IPC.
    const page1 = await searchWire(port, 'read back & from:skip', { limit: 50, me: 'fleet:skip' })
    assert.equal(page1.results.length, 25)
    assert.ok(page1.results.every(r => r.text.startsWith('read back recent hit ')))
    assert.equal(page1.morePossible, true)
    assert.equal(page1.page?.morePossible, true)
    assert.ok(typeof page1.nextBefore === 'string' && page1.nextBefore === page1.autoWindowSince)
    assert.equal(page1.page?.nextBefore, page1.nextBefore)

    // 2. Passing `before: page1.nextBefore` retrieves the 8 ten-day-old hits with
    //    zero overlap with page1, and advances `nextBefore` to 14d ago.
    const page2 = await searchWire(port, 'read back & from:skip', {
      limit: 50,
      me: 'fleet:skip',
      as: { before: page1.nextBefore },
    })
    assert.equal(page2.results.length, 8)
    assert.ok(page2.results.every(r => r.text.startsWith('read back ten-day hit ')))
    assert.equal(page2.morePossible, true)
    assert.ok(page2.nextBefore < page1.nextBefore)

    // Writing `before:` inside the query expression produces the identical page.
    const page2Inline = await searchWire(port, `read back & from:skip & before:${page1.nextBefore}`, {
      limit: 50,
      me: 'fleet:skip',
    })
    assert.deepEqual(
      page2Inline.results.map(r => r.id).sort((a, b) => a - b),
      page2.results.map(r => r.id).sort((a, b) => a - b),
    )

    // 3. Passing `before: page2.nextBefore` finds 0 hits in 7d and 0 in 90d,
    //    widens to unbounded, and returns the 3 120-day-old hits with no
    //    further continuation.
    const page3 = await searchWire(port, 'read back & from:skip', {
      limit: 50,
      me: 'fleet:skip',
      as: { before: page2.nextBefore },
    })
    assert.equal(page3.results.length, 3)
    assert.ok(page3.results.every(r => r.text.startsWith('read back ancient hit ')))
    assert.equal(page3.morePossible, undefined)
    assert.equal(page3.nextBefore, undefined)

    // 4. Unwindowed dense query with 0 hits in 7d (`from:archivist`) widens to
    //    90d automatically, returns the 2 thirty-day hits, and continues to 150d.
    const archivist1 = await searchWire(port, 'read back & from:archivist', { limit: 50, me: 'fleet:skip' })
    assert.equal(archivist1.results.length, 2)
    assert.ok(archivist1.results.every(r => r.text.startsWith('read back thirty-day archivist hit ')))
    assert.equal(archivist1.morePossible, true)

    const archivist2 = await searchWire(port, 'read back & from:archivist', {
      limit: 50,
      me: 'fleet:skip',
      as: { before: archivist1.nextBefore },
    })
    assert.deepEqual(archivist2.results.map(r => r.text), ['read back primordial archivist hit'])
    assert.equal(archivist2.morePossible, undefined)
  } finally {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

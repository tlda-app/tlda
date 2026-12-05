// The subscribe-filter wire, end to end.
//
// The block-scoped history query crosses four seams: the socket handler, the
// queryPage lambda that chooses the block query, the off-loop store proxy that
// must expose the method, and the SQL itself. Calling history() with a stub
// queryPage proves the first end; calling queryChatHistoryBlocks() directly
// proves the last. Neither says anything about whether they are connected, and
// AGENTS.md §"Prove the wire, not the two ends" exists because that gap has
// shipped here three times.
//
// This is the class the project says a test is for: a failure that would be
// both silent and destructive. A severed seam here returns an empty history
// page, which reads to the user as "there is nothing older" rather than as an
// error — the scrollback simply stops.

import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'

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

/** Subscribe over the real socket and return the whole history reply. */
async function pageOverWebSocket(port, filter, fields, subId = 'sub-wire', { preface = [], seen = [], settleMs = 0 } = {}) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no filter-events within 20s')), 20_000)
      // The envelope is `{ event, data }`, not `{ type, ... }`. Matching the
      // wrong shape here returns an empty page forever, which is exactly the
      // severed-wire symptom this test exists to detect — an instrument that
      // cannot see the thing reports its absence just as confidently.
      ws.on('message', raw => {
        let msg
        try { msg = JSON.parse(raw.toString()) } catch { return }
        if (msg.event === 'filter-events') seen.push(msg.data?.subId)
        if (msg.event === 'filter-events' && msg.data?.subId === subId) {
          clearTimeout(timer)
          // Keep listening a moment so a late reply to a preface subscription is seen.
          setTimeout(() => resolve(msg.data), settleMs)
        }
      })
      for (const message of preface) ws.send(JSON.stringify(message))
      ws.send(JSON.stringify({ type: 'subscribe-filter', subId, filter, ...fields }))
    })
  } finally {
    ws.close()
  }
}

/** Subscribe a filter over the real socket and collect the history page. */
async function historyOverWebSocket(port, filter, { window = 10, before = null } = {}) {
  return (await pageOverWebSocket(port, filter, { window, before })).events || []
}

test('subscribe-filter returns history through the block-scoped query', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-history-wire-'))
  const dbPath = join(dir, 'fleet.db')

  const store = new FleetStore(dbPath, { taskDoc: false })
  for (let i = 0; i < 6; i++) {
    await store.insertEventRecord({
      type: 'chat',
      from: i % 2 === 0 ? 'fleet:aaa' : 'fleet:bbb',
      to: i % 2 === 0 ? 'fleet:bbb' : 'fleet:aaa',
      text: `wire-m${i}`,
      timestamp: `2026-08-0${i + 1}T00:00:00.000Z`,
    }, { notify: false })
  }
  store.close?.()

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
    const events = await historyOverWebSocket(port, [[['from', 'fleet:aaa']]])

    // The seam being proven: rows come back at all. An empty page here is what a
    // severed wire looks like, and it is indistinguishable from "no history" at
    // the panel.
    assert.ok(events.length > 0, 'subscribe-filter returned an empty history page')

    // Recipients survive the block query's own exit. Raw rows would leave every
    // `to:` term matching nothing, which is silent loss rather than an error.
    for (const event of events) {
      assert.ok(Array.isArray(event.recipients), `event ${event.text} has no recipients array`)
    }

    const texts = events.map(e => e.text)
    assert.ok(texts.every(t => t.startsWith('wire-m')), `unexpected rows: ${texts.join()}`)
  } finally {
    child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a reconnect after a restart reads only rows after the held one; otherwise the full window as before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-history-catch-up-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  // Rows a day apart, far outside the catch-up's one-minute overlap.
  for (let i = 1; i <= 8; i++) {
    await store.insertEventRecord({
      type: 'chat', from: 'fleet:aaa', to: 'fleet:bbb', text: `catch-up-m${i}`,
      timestamp: `2026-08-0${i}T00:00:00.000Z`,
    }, { notify: false })
  }
  store.close?.()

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
  const filter = [[['from', 'fleet:aaa']]]
  const texts = page => page.events.map(event => event.text)
  const contract = page => ({ texts: texts(page), hasMore: page.hasMore, nextCursor: page.nextCursor,
    nextCursorId: page.nextCursorId, truncated: page.truncated, catchUp: page.catchUp })

  try {
    await waitForServer(child)
    const first = await pageOverWebSocket(port, filter, { window: 10 })
    assert.equal(texts(first).length, 8)
    assert.ok(Number.isSafeInteger(first.bootId), 'history replies carry the boot that answered them')
    const held = '2026-08-05T00:00:00.000Z'

    // A different boot: only what arrived since the held row (inclusive, via
    // the overlap), and nothing older.
    const restarted = await pageOverWebSocket(port, filter, { window: 10, after: held, afterBootId: first.bootId - 1 })
    assert.equal(restarted.catchUp, true)
    assert.deepEqual(texts(restarted), ['catch-up-m5', 'catch-up-m6', 'catch-up-m7', 'catch-up-m8'])

    // The same boot: this tab's socket dropped while the server kept serving.
    // The full window, exactly as a first subscribe.
    const sameBoot = await pageOverWebSocket(port, filter, { window: 10, after: held, afterBootId: first.bootId })
    assert.deepEqual(contract(sameBoot), contract(first))

    // Overflow: more rows since the held one than the window holds. The reply
    // is the full window with today's exact contract.
    const plain = await pageOverWebSocket(port, filter, { window: 2 })
    const overflow = await pageOverWebSocket(port, filter, { window: 2, after: held, afterBootId: first.bootId - 1 })
    assert.equal(plain.hasMore, true)
    assert.deepEqual(contract(overflow), contract(plain))

    // Window 0 (an arrivals-only subscription): no history is read or sent,
    // while a windowed subscription on the same socket still gets its page.
    const seen = []
    await pageOverWebSocket(port, filter, { window: 1 }, 'sub-windowed', {
      preface: [{ type: 'subscribe-filter', subId: 'sub-arrivals', filter, window: 0 }], seen, settleMs: 500 })
    assert.deepEqual(seen, ['sub-windowed'])
  } finally {
    child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})

// The `lifecycle` wake's reply is the daemon's result when
// the wake settles inside the reply window; past it, the reply is pending under
// the operation id and the caller is messaged the outcome when it settles.
// Real server; the daemon is a WebSocket answering `wake`.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'

const CALLER = 'fleet:wake-caller'
const SLEEPER = 'fleet:wake-sleeper'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startServer(t, { replyWaitMs }) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lifecycle-wake-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  for (const id of [CALLER, SLEEPER]) await store.upsertAgent({ id, friendly_name: id.slice(6), labels: [], registered_at: now, last_seen: now, dead: false, metadata: { kind: 'claude' } })
  store.setAgentDaemonRoute(SLEEPER, 'mini:testing')
  store.close()
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_LIFECYCLE_WAKE_REPLY_WAIT_MS: String(replyWaitMs),
      // Plain HTTP, whatever certificate this machine has.
      TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const sockets = []
  t.after(async () => {
    for (const ws of sockets) ws.close()
    if (child.exitCode == null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)) }
    rmSync(dir, { recursive: true, force: true })
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const open = async path => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    sockets.push(ws)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    return ws
  }
  return { dbPath, open }
}

async function openDaemon(open, answerWake) {
  const ws = await open('/ws/fleet-daemon')
  ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    if (message.type !== 'rpc' || message.op !== 'wake') return
    void Promise.resolve(answerWake(message)).then(result => ws.send(JSON.stringify({ type: 'rpc-reply', id: message.id, result })))
  })
  const welcome = new Promise(resolve => ws.on('message', raw => { if (JSON.parse(String(raw)).type === 'daemon-welcome') resolve() }))
  ws.send(JSON.stringify({ type: 'daemon-hello', machine_id: 'mini', env_name: 'testing', boot_id: Date.now(), install_path: import.meta.dirname, hostname: 'mini.local', version: 'test' }))
  await welcome
}

async function lifecycleWake(open) {
  const ws = await open('/ws/fleet')
  const id = randomUUID()
  const operationId = `${CALLER}:mcp-spawn:${randomUUID()}`
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no spawn reply within 60s')), 60_000)
    ws.on('message', raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      clearTimeout(timer)
      resolve(message)
    })
  })
  // What the MCP lifecycle wake sends.
  ws.send(JSON.stringify({ type: 'spawn', id, from: CALLER, operation_id: operationId, agent: 'wake-sleeper', fresh: false, await_ready: true }))
  return { reply: await reply, operationId }
}

const wakeResult = { ok: true, resumed: true, harness: 'claude', tmux_session: 'fleet-wake-sleeper' }

test('a wake settled inside the window replies with the daemon\'s result', { timeout: 180_000 }, async (t) => {
  const { open } = await startServer(t, { replyWaitMs: 20_000 })
  await openDaemon(open, () => wakeResult)
  const { reply } = await lifecycleWake(open)
  assert.equal(reply.error, undefined, JSON.stringify(reply))
  assert.equal(reply.result.ok, true, JSON.stringify(reply))
  assert.equal(reply.result.resumed, true)
  assert.notEqual(reply.result.status, 'pending')
})

test('a wake settled after the window replies pending under its operation id, and the caller is told the outcome', { timeout: 180_000 }, async (t) => {
  const { open, dbPath } = await startServer(t, { replyWaitMs: 1000 })
  await openDaemon(open, () => new Promise(resolve => setTimeout(() => resolve(wakeResult), 3000)))
  const { reply, operationId } = await lifecycleWake(open)
  assert.equal(reply.result.status, 'pending', JSON.stringify(reply))
  assert.equal(reply.result.outcome_by_message, true)
  assert.equal(reply.result.operation_id, operationId)
  const deadline = Date.now() + 30_000
  let notice = null
  while (!notice && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    const db = new Database(dbPath, { readonly: true })
    try {
      const row = db.prepare("SELECT from_id, text, metadata, (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = events.id) AS to_json FROM events WHERE from_id = 'fleet:tlda' AND metadata LIKE '%wake_completed%' ORDER BY id DESC LIMIT 1").get()
      notice = row ? { ...row, metadata: JSON.parse(row.metadata) } : null
    } finally {
      db.close()
    }
  }
  assert.ok(notice, 'the caller has a wake_completed message')
  assert.equal(notice.from_id, 'fleet:tlda')
  assert.deepEqual(JSON.parse(notice.to_json), [CALLER], 'to the caller only')
  assert.equal(notice.metadata.operation_id, operationId)
  assert.equal(notice.metadata.already_alive, false)
  assert.match(notice.text, /^\*\*wake completed\*\* — `.*`\.\n\nprocess started\. .*'s MCP announces its unread mail once Claude has listed the tools; this does not confirm that .* takes a turn \(a message shows read once .* has fetched it\)\.\n\noperation: `/)
})

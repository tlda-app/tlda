import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { CONFIRM_BUDGET_MS, CONFIRM_RETRY_MS, confirmJoinedIdentity, forgetJoinedIdentity, readJoinedIdentity, recordJoinedIdentity } from './join.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const settings = { sessionId: 'session_jointest', machine: 'claude-cloud-test', server: 'http://127.0.0.1:1', envName: 'cloud' }
const scratch = t => { const dir = mkdtempSync(join(tmpdir(), 'cloud-join-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }

test('the recorded identity is the one this session and machine last joined as, and nothing else', t => {
  const dir = scratch(t)
  assert.equal(readJoinedIdentity(dir, settings), null, 'nothing recorded yet')
  recordJoinedIdentity(dir, settings, 'fleet:migrated')
  assert.equal(readJoinedIdentity(dir, settings), 'fleet:migrated')
  assert.equal(readJoinedIdentity(dir, { ...settings, sessionId: 'session_other' }), null, 'another session does not inherit it')
  assert.equal(readJoinedIdentity(dir, { ...settings, machine: 'claude-cloud-other' }), null, 'nor another machine')
  writeFileSync(join(dir, 'identity.json'), '{not json')
  assert.equal(readJoinedIdentity(dir, settings), null)
  recordJoinedIdentity(dir, settings, 'fleet:x'); forgetJoinedIdentity(dir)
  assert.equal(readJoinedIdentity(dir, settings), null)
})

test('a definite answer other than the recorded id is definite; only a server that never answered is not', async () => {
  const wait = async () => {}
  const answer = reply => ({ wsCloudIdentity: async () => reply })
  const refuse = message => ({ wsCloudIdentity: async () => { throw Object.assign(new Error(message), { serverRefused: true }) } })
  assert.equal(await confirmJoinedIdentity(settings, 'fleet:migrated', { wait, register: answer({ fleetId: 'fleet:migrated', joined: true }) }), 'fleet:migrated')
  await assert.rejects(confirmJoinedIdentity(settings, 'fleet:migrated', { wait, register: answer({ fleetId: 'fleet:48fce141', joined: true }) }),
    error => error.definite && /recorded as fleet:migrated, but the server answers fleet:48fce141 for session session_jointest under claude-cloud-test/.test(error.message))
  await assert.rejects(confirmJoinedIdentity(settings, 'fleet:migrated', { wait, register: answer({ fleetId: 'fleet:migrated', joined: false }) }),
    error => error.definite && /\(not yet joined\)/.test(error.message))
  await assert.rejects(confirmJoinedIdentity(settings, 'fleet:migrated', { wait, register: refuse('fleet:migrated for cloud session session_jointest was retired; reanimate it to rejoin') }),
    error => error.definite && /the server refuses session session_jointest under claude-cloud-test: .*was retired/.test(error.message))
  await assert.rejects(confirmJoinedIdentity(settings, 'fleet:migrated', { wait, register: { wsCloudIdentity: async () => { throw new Error('registration timed out connecting') } } }), error => !error.definite)
  await assert.rejects(confirmJoinedIdentity(settings, 'fleet:migrated', { wait: async () => { throw new Error('could not reach') } }), error => !error.definite)
})

// A fleet server that answers health and the cloud-identity request as told.
async function fleetServer(t, identity) {
  const http = createServer((request, response) => {
    if (request.url === '/api/health') return response.end('{"ok":true}')
    response.statusCode = 404; response.end()
  })
  const sockets = new WebSocketServer({ server: http })
  let asked = 0
  sockets.on('connection', socket => socket.on('message', raw => {
    const message = JSON.parse(raw)
    if (message.type !== 'cloud-identity') return
    // `silentFirst`: the first request is never answered, so its ack times out.
    if (identity.silentFirst && ++asked === 1) return
    socket.send(JSON.stringify(identity.error ? { id: message.id, error: { message: identity.error } } : { id: message.id, result: { ok: true, ...identity } }))
  }))
  await new Promise(done => http.listen(0, '127.0.0.1', done))
  t.after(() => { for (const client of sockets.clients) client.terminate(); sockets.close(); http.close() })
  return `http://127.0.0.1:${http.address().port}`
}

async function unreachable() {
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${probe.address().port}`; await new Promise(done => probe.close(done))
  return address
}

// The real launcher with a recorded identity, sent the MCP initialize at once.
function startRecorded(t, server, recorded = 'fleet:recorded', { nodeArgs = [] } = {}) {
  const home = scratch(t)
  const configDir = join(home, '.config', 'tlda-cloud'); mkdirSync(configDir, { recursive: true })
  recordJoinedIdentity(configDir, { sessionId: 'session_recorded', machine: 'claude-cloud-test' }, recorded)
  const child = spawn(process.execPath, [...nodeArgs, join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'session_recorded', TLDA_FLEET_SERVER: server, TLDA_CLOUD_MACHINE: 'claude-cloud-test' } })
  t.after(() => child.kill('SIGKILL'))
  const run = { child, configDir, stderr: '', started: Date.now() }
  child.stderr.on('data', chunk => { run.stderr += chunk })
  run.exited = new Promise(done => child.once('exit', code => done(code)))
  run.answered = new Promise(done => {
    let buffer = ''
    child.stdout.on('data', chunk => {
      buffer += chunk
      for (const line of buffer.split('\n')) { try { const message = JSON.parse(line); if (message.id === 1) done({ message, elapsed: Date.now() - run.started }) } catch { /* partial line */ } }
    })
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }) + '\n')
  return run
}

test('a recorded start confirmed by the server serves at once, as that id', { timeout: 60000 }, async t => {
  const run = startRecorded(t, await fleetServer(t, { agent_id: 'fleet:recorded', joined: true }))
  const { message, elapsed } = await run.answered
  assert.ok(message.result?.serverInfo, JSON.stringify(message))
  assert.ok(elapsed < 10000, `the handshake took ${elapsed}ms; stderr:\n${run.stderr}`)
  assert.match(run.stderr, /tlda cloud join: server confirms fleet:recorded; serving/)
})

test('a recorded start the server refuses (a retired row) or answers with another id never serves, and forgets the record', { timeout: 60000 }, async t => {
  for (const [identity, said] of [
    [{ error: 'fleet:recorded for cloud session session_recorded was retired; reanimate it to rejoin' }, /the server refuses session session_recorded under claude-cloud-test: fleet:recorded for cloud session session_recorded was retired/],
    [{ agent_id: 'fleet:someone-else', joined: true }, /recorded as fleet:recorded, but the server answers fleet:someone-else/],
  ]) {
    const run = startRecorded(t, await fleetServer(t, identity))
    const code = await Promise.race([run.exited, run.answered.then(() => 'answered')])
    assert.equal(code, 1, `expected an exit before serving; stderr:\n${run.stderr}`)
    assert.match(run.stderr, said)
    assert.match(run.stderr, /stopping, and the next start joins from the server/)
    assert.equal(existsSync(join(run.configDir, 'identity.json')), false, 'the record is forgotten')
  }
})

test('with the server unreachable, a recorded start still answers the handshake inside the 30s limit, after the budget', { timeout: 60000 }, async t => {
  const run = startRecorded(t, await unreachable())
  const { message, elapsed } = await run.answered
  assert.ok(message.result?.serverInfo, JSON.stringify(message))
  assert.ok(elapsed >= CONFIRM_BUDGET_MS && elapsed < 28000, `the handshake took ${elapsed}ms; stderr:\n${run.stderr}`)
  assert.match(run.stderr, new RegExp(`no answer from the server within ${CONFIRM_BUDGET_MS / 1000}s of starting; serving as fleet:recorded, recorded at the last join, while confirming`))
})

test('the budget counts from process start, so a slow node startup does not push the handshake past the limit', { timeout: 60000 }, async t => {
  // A cold container resume spent 6.3s in node before join.mjs ran; stand in
  // for that with a preload that blocks for 6s.
  const slowStart = join(scratch(t), 'slow-start.mjs')
  writeFileSync(slowStart, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000)\n')
  const run = startRecorded(t, await unreachable(), 'fleet:recorded', { nodeArgs: ['--import', pathToFileURL(slowStart).href] })
  const { message, elapsed } = await run.answered
  assert.ok(message.result?.serverInfo, JSON.stringify(message))
  assert.ok(elapsed >= CONFIRM_BUDGET_MS && elapsed < CONFIRM_BUDGET_MS + 4000, `the handshake took ${elapsed}ms; stderr:\n${run.stderr}`)
})

test('a confirmation the server did not answer inside the budget is tried again until the server confirms', { timeout: 90000 }, async t => {
  const run = startRecorded(t, await fleetServer(t, { agent_id: 'fleet:recorded', joined: true, silentFirst: true }))
  const { message } = await run.answered
  assert.ok(message.result?.serverInfo, JSON.stringify(message))
  const deadline = Date.now() + 5000 + CONFIRM_RETRY_MS + 15000
  while (!/server confirms fleet:recorded/.test(run.stderr) && Date.now() < deadline) await new Promise(done => setTimeout(done, 200))
  assert.match(run.stderr, new RegExp(`the server did not answer \\(.*\\); serving as fleet:recorded unconfirmed, confirming again in ${CONFIRM_RETRY_MS / 1000}s`))
  assert.match(run.stderr, /tlda cloud join: server confirms fleet:recorded/, `never confirmed; stderr:\n${run.stderr}`)
})

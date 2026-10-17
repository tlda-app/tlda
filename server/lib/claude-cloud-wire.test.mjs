// Real unified-server chat → notification policy → Claude cloud CLI dispatch.
// The provider is a stand-in `claude` on the server's PATH that records what it
// was given; no cloud session is reached and no model turn runs.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { createHostedBridge } from '../../scripts/hosted-mcp-bridge.mjs'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const sleep = ms => new Promise(done => setTimeout(done, ms))
const WORKER = 'fleet:cloud-worker'
const SESSION = 'session_wiretest'

// The ids a 📬 cloud notice carries, read back for assertions.
const parseCloudNotice = text => {
  const match = /^📬 Check your inbox\(\)\. You have mail for (fleet:[\w-]+): event (\d+), dispatch ([\w-]+)\.$/.exec(String(text).trim())
  return match ? { recipientId: match[1], eventId: Number(match[2]), dispatchId: match[3] } : null
}

// One disposable deployment: config directory, stand-in CLI, fleet database.
async function deployment() {
  const state = mkdtempSync(join(tmpdir(), 'tlda-claude-cloud-wire-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const account = join(state, 'account'); mkdirSync(account)
  const bin = join(state, 'bin'); mkdirSync(bin)
  const calls = join(state, 'calls.jsonl')
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs')
const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), stdin, env: process.env }) + '\\n')
console.log(JSON.stringify({ ok: true, session_id: process.argv[4], url: 'https://claude.ai/code/' + process.argv[4] }))
`)
  chmodSync(join(bin, 'claude'), 0o755)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`
  const env = Object.fromEntries(['HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'cloud-wire', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', CLOUD_WORKER_TOKEN: randomBytes(32).toString('hex'),
    // A server launched from a Claude session carries that session's identity.
    CLAUDE_CODE_SESSION_ID: 'parent-session-must-not-leak' })
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: cloud-wire\n  values:\n    cloud-wire:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  const configure = bindings => writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), ...(bindings ? { hostedEvents: { namespace: 'cloud-wire', callbackOrigins: [], bindings } } : {}) }))
  const binding = (recipientId, session = SESSION) => ({ recipientId, hostedThreadId: session, tokenEnv: 'CLOUD_WORKER_TOKEN', claudeCloud: { mode: 'cli', accountContext: account } })
  const recorded = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  async function waitForCalls(count) {
    for (let i = 0; i < 100 && recorded().length < count; i++) await sleep(50)
    return recorded()
  }
  let pid = null, wire = null
  const log = () => { try { return readFileSync(join(state, 'server.log'), 'utf8') } catch { return '(no server log)' } }
  async function start() {
    const script = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},reclaimPort:false}));`
    pid = Number(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env, encoding: 'utf8', timeout: 10000 }).trim())
    let healthy = false
    for (let i = 0; i < 150 && !healthy; i++) {
      try { healthy = (await fetch(base + '/api/health', { signal: AbortSignal.timeout(5000) })).ok } catch {}
      if (!healthy) await sleep(100)
    }
    assert.ok(healthy, 'server never became healthy:\n' + log())
    const pending = new Map()
    let resolveOpen, rejectOpen
    const opened = new Promise((done, fail) => { resolveOpen = done; rejectOpen = fail })
    wire = new ResilientWS({
      url: () => base.replace('http:', 'ws:') + '/ws/fleet', label: 'cloud-wire', connectAttemptTimeoutMs: 5000,
      onOpen: () => resolveOpen(),
      onMessage: message => {
        const request = pending.get(message.id)
        if (!request) return
        if (message.error) request.reject(new Error(JSON.stringify(message.error)))
        else request.resolve(message.result)
      },
      onClose: reason => { rejectOpen(new Error(`Fleet wire closed: ${reason}`)); rejectWsRequests(pending, request => new Error(`closed during ${request.type}: ${reason}`)) },
    })
    wire.connect(); await opened
    let serial = 0
    return (type, payload) => { const id = `cloud-${++serial}`; return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ id, type, ...payload }) }) }
  }
  async function stop() {
    wire?.close(); wire = null
    if (!pid) return
    try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    for (let i = 0; i < 100; i++) {
      let alive
      try { const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); alive = !!stat && !stat.startsWith('Z') }
      catch (error) { if (error.status !== 1) throw error; alive = false }
      if (!alive) break
      await sleep(100)
    }
    pid = null
  }
  async function seed(fn) {
    const oldConfig = process.env.TLDA_CONFIG_DIR; process.env.TLDA_CONFIG_DIR = configDir
    const { FleetStore } = await import('./fleet-store.mjs')
    const store = new FleetStore(env.TLDA_FLEET_DB, { taskDoc: false })
    try { return await fn(store) } finally {
      store.close()
      if (oldConfig === undefined) delete process.env.TLDA_CONFIG_DIR; else process.env.TLDA_CONFIG_DIR = oldConfig
    }
  }
  const cleanup = async () => { await stop(); rmSync(state, { recursive: true, force: true }) }
  return { state, env, base, account, configure, binding, recorded, waitForCalls, start, stop, seed, log, cleanup }
}

test('a chat to a Claude cloud binding queues one CLI notice into its session', { timeout: 60000 }, async () => {
  const d = await deployment()
  try {
    d.configure([d.binding(WORKER)])
    await d.seed(async store => {
      await store.upsertAgent({ id: WORKER, friendly_name: 'cloud-worker', human: false, dead: false })
      await store.ensureSubscription({ owner: WORKER, query: 'to:me', notificationPolicy: 'immediate' })
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()

    const first = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'Please summarize chapter 2.', _tempId: 'cloud-first' })
    assert.doesNotMatch(first.receipts[0].reason || '', /no active hosted event subscription/, 'a Claude route needs no webhook subscription')
    const [call] = await d.waitForCalls(1)
    assert.ok(call, 'the configured session was never dispatched to:\n' + d.log())
    assert.deepEqual(call.argv, ['-p', '--cloud', SESSION, '--output-format', 'json'])
    assert.ok(isFullyMarked(call.stdin), `the notice must read as the app speaking, not the owner: ${JSON.stringify(call.stdin)}`)
    assert.equal(call.stdin.trim().split('\n').length, 1, 'one line, like every terminal notice')
    const notice = parseCloudNotice(call.stdin)
    assert.equal(notice?.recipientId, WORKER); assert.equal(notice.eventId, first.event_ids[0]); assert.ok(notice.dispatchId)
    assert.doesNotMatch(call.stdin, /chapter 2/, 'the notice carries ids, never message text')
    assert.equal(call.env.CLAUDE_CONFIG_DIR, d.account)
    assert.equal(call.env.CLAUDE_CODE_SESSION_ID, undefined, 'the server\'s own session identity must not reach the CLI')
    assert.equal(call.env.CLOUD_WORKER_TOKEN, undefined, 'binding secrets must not reach the CLI')

    let traced = []
    for (let i = 0; i < 100 && !traced.some(row => row.operation === 'hosted-event.notify'); i++) {
      traced = (await (await fetch(d.base + '/api/diagnostics/control-plane-traces?trace_id=' + encodeURIComponent(first.trace_id), { headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW } })).json()).trace.events
      await sleep(50)
    }
    assert.equal(traced.find(row => row.operation === 'hosted-event.notify')?.status, 'cloud-queued')

    // A later message is a new event and a new turn; the first is unaffected.
    const second = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'And chapter 3.', _tempId: 'cloud-second' })
    const calls = await d.waitForCalls(2)
    assert.equal(calls.length, 2)
    assert.equal(parseCloudNotice(calls[1].stdin).eventId, second.event_ids[0])
    await sleep(300)
    assert.equal(d.recorded().length, 2, 'each event is dispatched once')
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally { await d.cleanup() }
})

test('a worker minted with `tlda agent mint-cloud` is woken through its binding and claimed by its first contact', { timeout: 90000 }, async () => {
  const d = await deployment()
  try {
    d.configure(null)
    await d.seed(store => store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true }))
    await d.start()
    const minted = execFileSync(process.execPath, [join(repo, 'cli/tlda.mjs'), 'agent', 'mint-cloud', 'cloud-worker', '--session', 'cse_wiretest'], { cwd: repo, env: d.env, encoding: 'utf8', timeout: 30000 })
    const fleetId = minted.match(/as (fleet:[\w-]+)\./)?.[1]
    assert.ok(fleetId, minted)
    assert.match(minted, new RegExp(`recipientId: ${fleetId}\\n\\s+hostedThreadId: ${SESSION}`), 'the printed binding names the minted id and the session')
    await d.stop()
    await d.seed(async store => {
      const row = await store.getAgent(fleetId)
      assert.equal(row.human, false); assert.equal(row.metadata?.shell, true)
      assert.equal(await store.getAgentDaemonRoute?.(fleetId) ?? null, null, 'a cloud worker has no daemon route')
    })

    // The operator adds the printed binding and restarts.
    d.configure([d.binding(fleetId)])
    const rpc = await d.start()
    const sent = await rpc('chat', { from: 'fleet:test-sender', to: fleetId, message: 'First task.', _tempId: 'minted-first' })
    const [call] = await d.waitForCalls(1)
    assert.ok(call, 'a minted, bound worker was never woken:\n' + d.log())
    assert.equal(parseCloudNotice(call.stdin).eventId, sent.event_ids[0])

    // The worker's first authenticated contact is its login: the shell is claimed.
    const bridge = createHostedBridge({ server: d.base, recipient: fleetId, thread: SESSION, token: d.env.CLOUD_WORKER_TOKEN })
    await bridge.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const inbox = (await bridge.handle({ method: 'tools/call', params: { name: 'inbox', arguments: {} } })).structuredContent
    assert.ok(inbox.messages.some(row => row.id === sent.event_ids[0]))
    await d.stop()
    await d.seed(async store => assert.equal((await store.getAgent(fleetId)).metadata?.shell ?? null, null, 'first contact must clear the reserved shell'))
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally { await d.cleanup() }
})

test('one owner\'s environment token serves several agents, each picked out by its session', { timeout: 60000 }, async () => {
  const d = await deployment()
  try {
    const agents = [['fleet:dan-drafts', 'session_dandrafts'], ['fleet:dan-notes', 'session_dannotes']]
    d.configure(agents.map(([id, session]) => d.binding(id, session)))
    await d.seed(async store => {
      for (const [id] of agents) {
        await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false })
        await store.ensureSubscription({ owner: id, query: 'to:me', notificationPolicy: 'immediate' })
      }
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()
    for (const [id, session] of agents) {
      const bridge = createHostedBridge({ server: d.base, recipient: id, thread: session, token: d.env.CLOUD_WORKER_TOKEN })
      await bridge.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } })
      const bound = await bridge.handle({ method: 'tools/call', params: { name: 'hosted_binding', arguments: {} } })
      assert.deepEqual(bound.structuredContent, { recipient_id: id, hosted_thread_id: session })
    }
    // The shared token alone does not say which agent is calling.
    const anonymous = await fetch(d.base + '/mcp/hosted', { method: 'POST', headers: { authorization: 'Bearer ' + d.env.CLOUD_WORKER_TOKEN, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(anonymous.status, 401)
    const sent = await rpc('chat', { from: 'fleet:test-sender', to: 'fleet:dan-notes', message: 'Notes for chapter 4.', _tempId: 'dan-notes-1' })
    const [call] = await d.waitForCalls(1)
    assert.deepEqual(call?.argv, ['-p', '--cloud', 'session_dannotes', '--output-format', 'json'], 'mail to the second agent wakes the second session')
    assert.equal(parseCloudNotice(call.stdin).eventId, sent.event_ids[0])
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally { await d.cleanup() }
})

test('a claudeCloud binding is validated where the server reads its configuration', async () => {
  const { validateHostedEventsConfig } = await import('../../shared/hosted-events-config.mjs')
  const config = claudeCloud => ({ namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: WORKER, hostedThreadId: SESSION, tokenEnv: 'T', claudeCloud }] })
  assert.ok(validateHostedEventsConfig(config({ mode: 'cli', accountContext: '/srv/claude/owner' })))
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'routine', accountContext: '/srv/claude/owner' })), /routine dispatch is not wired/)
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'cli', accountContext: 'relative/dir' })), /absolute path/)
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'cli', accountContext: '/a', token: 'x' })), /invalid claudeCloud route/)
  assert.throws(() => validateHostedEventsConfig({ ...config({ mode: 'cli', accountContext: '/a' }), bindings: [{ recipientId: WORKER, hostedThreadId: 'some-thread', tokenEnv: 'T', claudeCloud: { mode: 'cli', accountContext: '/a' } }] }), /cloud session id/)
  const pair = (contextB, cloudB = true) => ({ namespace: 'n', callbackOrigins: [], bindings: [
    { recipientId: 'fleet:a', hostedThreadId: 'session_a', tokenEnv: 'SHARED', claudeCloud: { mode: 'cli', accountContext: '/owner' } },
    { recipientId: 'fleet:b', hostedThreadId: 'session_b', tokenEnv: 'SHARED', ...(cloudB ? { claudeCloud: { mode: 'cli', accountContext: contextB } } : {}) }] })
  assert.ok(validateHostedEventsConfig(pair('/owner')), 'one owner may share a token across sessions')
  assert.throws(() => validateHostedEventsConfig(pair('/someone-else')), /shared across owners/)
  assert.throws(() => validateHostedEventsConfig(pair('/owner', false)), /shared across owners/)
})

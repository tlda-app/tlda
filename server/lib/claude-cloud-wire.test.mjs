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

const repo = fileURLToPath(new URL('../..', import.meta.url))
const sleep = ms => new Promise(done => setTimeout(done, ms))
const WORKER = 'fleet:cloud-worker'
const SESSION = 'session_wiretest'

test('a chat to a Claude cloud binding queues one CLI notice into its session', { timeout: 60000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'tlda-claude-cloud-wire-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const account = join(state, 'account'); mkdirSync(account)
  const bin = join(state, 'bin'); mkdirSync(bin)
  const calls = join(state, 'calls.jsonl')
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs')
const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), stdin, env: process.env }) + '\\n')
console.log(JSON.stringify({ ok: true, session_id: ${JSON.stringify(SESSION)}, url: 'https://claude.ai/code/${SESSION}' }))
`)
  chmodSync(join(bin, 'claude'), 0o755)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`
  const env = Object.fromEntries(['HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'cloud-wire', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', CLOUD_WORKER_TOKEN: randomBytes(32).toString('hex'),
    // A server launched from a Claude session carries that session's identity.
    CLAUDE_CODE_SESSION_ID: 'parent-session-must-not-leak' })
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), hostedEvents: { namespace: 'cloud-wire', callbackOrigins: [], bindings: [{ recipientId: WORKER, hostedThreadId: SESSION, tokenEnv: 'CLOUD_WORKER_TOKEN', claudeCloud: { mode: 'cli', accountContext: account } }] } }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: cloud-wire\n  values:\n    cloud-wire:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  const oldConfig = process.env.TLDA_CONFIG_DIR; process.env.TLDA_CONFIG_DIR = configDir
  const { FleetStore } = await import('./fleet-store.mjs')
  const store = new FleetStore(env.TLDA_FLEET_DB, { taskDoc: false })
  await store.upsertAgent({ id: WORKER, friendly_name: 'cloud-worker', human: false, dead: false })
  await store.ensureSubscription({ owner: WORKER, query: 'to:me', notificationPolicy: 'immediate' })
  await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
  store.close()
  if (oldConfig === undefined) delete process.env.TLDA_CONFIG_DIR; else process.env.TLDA_CONFIG_DIR = oldConfig
  const recorded = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  async function waitForCalls(count) {
    for (let i = 0; i < 100 && recorded().length < count; i++) await sleep(50)
    return recorded()
  }

  let pid, wire
  try {
    const start = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},reclaimPort:false}));`
    pid = Number(execFileSync(process.execPath, ['--input-type=module', '-e', start], { cwd: repo, env, encoding: 'utf8', timeout: 10000 }).trim())
    let healthy = false
    for (let i = 0; i < 150 && !healthy; i++) {
      try { healthy = (await fetch(base + '/api/health', { signal: AbortSignal.timeout(5000) })).ok } catch {}
      if (!healthy) await sleep(100)
    }
    assert.ok(healthy, 'server never became healthy')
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
    const rpc = (type, payload) => { const id = `cloud-${++serial}`; return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ id, type, ...payload }) }) }

    const first = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'Please summarize chapter 2.', _tempId: 'cloud-first' })
    assert.doesNotMatch(first.receipts[0].reason || '', /no active hosted event subscription/, 'a Claude route needs no webhook subscription')
    const [call] = await waitForCalls(1)
    assert.ok(call, 'the configured session was never dispatched to:\n' + readFileSync(join(state, 'server.log'), 'utf8'))
    assert.deepEqual(call.argv, ['-p', '--cloud', SESSION, '--output-format', 'json'])
    const notice = JSON.parse(call.stdin)
    assert.equal(notice.recipient_id, WORKER); assert.equal(notice.event_id, first.event_ids[0]); assert.ok(notice.dispatch_id)
    assert.doesNotMatch(call.stdin, /chapter 2/, 'the notice carries ids, never message text')
    assert.equal(call.env.CLAUDE_CONFIG_DIR, account)
    assert.equal(call.env.CLAUDE_CODE_SESSION_ID, undefined, 'the server\'s own session identity must not reach the CLI')
    assert.equal(call.env.CLOUD_WORKER_TOKEN, undefined, 'binding secrets must not reach the CLI')

    let traced = []
    for (let i = 0; i < 100 && !traced.some(row => row.operation === 'hosted-event.notify'); i++) {
      traced = (await (await fetch(base + '/api/diagnostics/control-plane-traces?trace_id=' + encodeURIComponent(first.trace_id), { headers: { authorization: 'Bearer ' + env.TLDA_TOKEN_RW } })).json()).trace.events
      await sleep(50)
    }
    assert.equal(traced.find(row => row.operation === 'hosted-event.notify')?.status, 'cloud-queued')

    // A later message is a new event and a new turn; the first is unaffected.
    const second = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'And chapter 3.', _tempId: 'cloud-second' })
    const calls2 = await waitForCalls(2)
    assert.equal(calls2.length, 2)
    assert.equal(JSON.parse(calls2[1].stdin).event_id, second.event_ids[0])
    await sleep(300)
    assert.equal(recorded().length, 2, 'each event is dispatched once')
  } catch (error) {
    try { error.message += '\nDisposable unified-server log:\n' + readFileSync(join(state, 'server.log'), 'utf8') } catch {}
    throw error
  } finally {
    wire?.close()
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      for (let i = 0; i < 100; i++) {
        let alive
        try { const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); alive = !!stat && !stat.startsWith('Z') }
        catch (error) { if (error.status !== 1) throw error; alive = false }
        if (!alive) break
        await sleep(100)
      }
    }
    rmSync(state, { recursive: true, force: true })
  }
})

test('a claudeCloud binding is validated where the server reads its configuration', async () => {
  const { validateHostedEventsConfig } = await import('../../shared/hosted-events-config.mjs')
  const config = claudeCloud => ({ namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: WORKER, hostedThreadId: SESSION, tokenEnv: 'T', claudeCloud }] })
  assert.ok(validateHostedEventsConfig(config({ mode: 'cli', accountContext: '/srv/claude/owner' })))
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'routine', accountContext: '/srv/claude/owner' })), /routine dispatch is not wired/)
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'cli', accountContext: 'relative/dir' })), /absolute path/)
  assert.throws(() => validateHostedEventsConfig(config({ mode: 'cli', accountContext: '/a', token: 'x' })), /invalid claudeCloud route/)
  assert.throws(() => validateHostedEventsConfig({ ...config({ mode: 'cli', accountContext: '/a' }), bindings: [{ recipientId: WORKER, hostedThreadId: 'some-thread', tokenEnv: 'T', claudeCloud: { mode: 'cli', accountContext: '/a' } }] }), /cloud session id/)
})

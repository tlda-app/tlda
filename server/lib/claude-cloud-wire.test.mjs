// Real unified-server chat → notification policy → Claude cloud CLI dispatch.
// The provider is a stand-in `claude` on the server's PATH that records what it
// was given; no cloud session is reached and no model turn runs.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { parse as parseYaml } from 'yaml'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { createHostedBridge } from '../../scripts/hosted-mcp-bridge.mjs'
import { isFullyMarked } from '../../shared/terminal-system-markers.mjs'
import { reportHook } from '../../scripts/claude-cloud-worker/turn-hook.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'
import { helloAndWelcome, openDaemonSocket } from './test-support/broker-daemon.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const sleep = ms => new Promise(done => setTimeout(done, ms))
const WORKER = 'fleet:cloud-worker'
const SESSION = 'session_wiretest'

// The ids a 📬 cloud notice carries, read back for assertions.
const parseCloudNotice = text => {
  const match = /^📬 (.+) ← (.+) · #(\d+)\. Check inbox\(\)\.$/.exec(String(text).trim())
  return match ? { recipientName: match[1], senderName: match[2], eventId: Number(match[3]) } : null
}

// One disposable deployment: config directory, stand-in CLI, fleet database.
async function deployment({ mockDocumentView = false, withBroker = false, preload = null, routineMock = false } = {}) {
  const state = mkdtempSync(join(tmpdir(), 'tlda-claude-cloud-wire-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const account = join(state, 'account'); mkdirSync(account)
  const bin = join(state, 'bin'); mkdirSync(bin)
  const calls = join(state, 'calls.jsonl')
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs')
const stdin = fs.readFileSync(0, 'utf8')
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), stdin, env: process.env }) + '\\n')
// An existing session is attached to; anything else is a description, and a
// new session is created. A first prompt containing FAIL is refused.
if (stdin.includes('FAIL')) { console.log(JSON.stringify({ ok: false, error: 'stand-in refused' })); process.exit(1) }
const session = /^(?:session|cse)_/.test(process.argv[4]) ? process.argv[4] : 'session_launched' + fs.readFileSync(${JSON.stringify(calls)}, 'utf8').split('\\n').filter(Boolean).length
console.log(JSON.stringify({ ok: true, session_id: session, url: 'https://claude.ai/code/' + session }))
`)
  chmodSync(join(bin, 'claude'), 0o755)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`
  const env = Object.fromEntries(['HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'cloud-wire', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: randomBytes(32).toString('hex'), TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', CLOUD_WORKER_TOKEN: randomBytes(32).toString('hex'),
    // A server launched from a Claude session carries that session's identity.
    CLAUDE_CODE_SESSION_ID: 'parent-session-must-not-leak',
    // Plain HTTP, whatever the host holds: the server serves HTTPS when it can
    // read a certificate pair, by default the mkcert pair under HOME, and this
    // harness speaks http:// to 127.0.0.1. On a machine with that pair (the
    // Mini) every test failed with "server never became healthy". These paths
    // never exist, so no pair is found.
    TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem') })
  const broker = withBroker ? await startTestBroker(join(state, 'broker')) : null
  if (broker) env.TLDA_BROKER_PASSWORD = broker.password
  const brokerConfig = broker ? { broker: parseYaml(readFileSync(join(broker.configDir, 'server.yaml'), 'utf8')).broker } : {}
  let nodeArgs = []
  if (mockDocumentView) {
    // The normal internal HTTP client resolves TLDA_TOKEN, whereas server
    // admission resolves TLDA_TOKEN_RW. Use the same disposable operator value.
    env.TLDA_TOKEN = env.TLDA_TOKEN_RW
    // Only the capture producer is synthetic. Production hosted completion,
    // upload, internal chat, policies, CLI dispatch and inbox images run intact.
    const preload = join(state, 'view-producer.mjs')
    writeFileSync(preload, `import { mock } from 'node:test'
if (process.argv[1] === ${JSON.stringify(join(repo, 'server/unified-server.mjs'))}) {
  mock.module(${JSON.stringify(new URL('../../mcp-server/lib/document-reader.mjs', import.meta.url).href)}, {
    namedExports: { createDocumentReader: () => ({ runView: async () => ({
      content: [{ type: 'text', text: 'Synthetic wire-test capture; not a real chapter.' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' }],
      provenance: { artifactId: 'wire-fixture', identity: { sourceRevision: 'fixture-revision', buildId: 'fixture-build' } },
    }) }) },
  })
}
`)
    nodeArgs = ['--experimental-test-module-mocks', '--import=' + preload]
  }
  if (preload) {
    const file = join(state, 'preload.mjs')
    writeFileSync(file, preload)
    nodeArgs = [...nodeArgs, '--import=' + file]
  }
  // The routine fire API, answered in the server process as documented: a new
  // session per fire, or a 401 for a prompt containing FAIL. Fires are
  // recorded; nothing leaves the machine.
  const fires = join(state, 'fires.jsonl')
  if (routineMock) {
    env.TLDA_LAUNCH_TOKEN = 'sk-ant-oat01-wire-test'
    const file = join(state, 'routine-mock.mjs')
    writeFileSync(file, `import { appendFileSync } from 'node:fs'
const real = globalThis.fetch
let created = 0
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith('https://api.anthropic.com/v1/claude_code/routines/')) return real(url, init)
  const body = JSON.parse(init.body || '{}')
  appendFileSync(${JSON.stringify(fires)}, JSON.stringify({ url: String(url), headers: init.headers, body }) + '\\n')
  if (String(body.text).includes('FAIL')) return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'stand-in' } }), { status: 401 })
  const session = 'session_launched' + ++created
  return new Response(JSON.stringify({ type: 'routine_fire', claude_code_session_id: session, claude_code_session_url: 'https://claude.ai/code/' + session }), { status: 200 })
}
`)
    nodeArgs = [...nodeArgs, '--import=' + file]
  }
  const routineFires = () => existsSync(fires) ? readFileSync(fires, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: cloud-wire\n  values:\n    cloud-wire:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  const configure = (bindings, extra = {}) => writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), ...brokerConfig, ...(bindings ? { hostedEvents: { namespace: 'cloud-wire', callbackOrigins: [], bindings } } : {}), ...extra }))
  const binding = (recipientId, session = SESSION) => ({ recipientId, hostedThreadId: session, tokenEnv: 'CLOUD_WORKER_TOKEN', claudeCloud: { mode: 'cli', accountContext: account } })
  const recorded = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  async function waitForCalls(count) {
    for (let i = 0; i < 100 && recorded().length < count; i++) await sleep(50)
    return recorded()
  }
  let pid = null, wire = null
  const log = () => { try { return readFileSync(join(state, 'server.log'), 'utf8') } catch { return '(no server log)' } }
  async function start({ operator = false } = {}) {
    const script = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},nodeArgs:${JSON.stringify(nodeArgs)},reclaimPort:false}));`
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
      headers: operator ? () => ({ authorization: 'Bearer ' + env.TLDA_TOKEN_RW }) : undefined,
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
    let alive = true
    for (let i = 0; i < 100; i++) {
      try { const stat = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); alive = !!stat && !stat.startsWith('Z') }
      catch (error) { if (error.status !== 1) throw error; alive = false }
      if (!alive) break
      await sleep(100)
    }
    assert.equal(alive, false, `Owned server ${pid} did not stop; state retained at ${state}`)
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
  const cleanup = async () => { await stop(); broker?.stop(); rmSync(state, { recursive: true, force: true }) }
  return { state, env, base, broker, account, configure, binding, recorded, routineFires, waitForCalls, start, stop, seed, log, cleanup }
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
    assert.ok(notice?.recipientName); assert.ok(notice.senderName); assert.equal(notice.eventId, first.event_ids[0])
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

test('hosted view completions notify by owner policy and return inline images', { timeout: 120000, ...NEED_NATS }, async () => {
  const d = await deployment({ mockDocumentView: true, withBroker: true })
  const names = ['immediate', 'hold', 'batch', 'unsubscribed']
  const ids = Object.fromEntries(names.map(name => [name, `fleet:view-${name}`]))
  const bindings = names.map((name, i) => {
    const tokenEnv = `WIRE_VIEW_TOKEN_${i}`
    d.env[tokenEnv] = randomBytes(32).toString('hex')
    const accountContext = join(d.state, 'account-' + name); mkdirSync(accountContext)
    return { ...d.binding(ids[name]), hostedThreadId: `session_view${name}`, tokenEnv, documentRead: true,
      claudeCloud: { mode: 'cli', accountContext } }
  })
  d.configure(bindings)
  let daemon
  const daemonCalls = []
  const local = 'fleet:local-copy'
  const get = async route => {
    const response = await fetch(d.base + route, { headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW }, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    return response.json()
  }
  const hosted = async (name, tool, args = {}) => {
    const response = await fetch(d.base + '/mcp/hosted', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + d.env[bindings[names.indexOf(name)].tokenEnv], 'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': tool },
      body: JSON.stringify({ jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'wire-view', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.error, undefined)
    return result.result
  }
  async function waitFor(check, label) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await check()
      if (value) return value
      await sleep(50)
    }
    throw new Error(`Timed out: ${label}`)
  }
  try {
    await d.seed(async store => {
      for (const name of names) {
        await store.upsertAgent({ id: ids[name], friendly_name: `view-${name}`, human: false })
        if (name !== 'unsubscribed') store.ensureSubscription({ owner: ids[name], query: 'to:my_labels', notificationPolicy: name === 'batch' ? 'batch(1s)' : name })
      }
      await store.upsertAgent({ id: local, friendly_name: 'local-copy', human: false })
      store.setAgentDaemonRoute(local, 'view-wire:cloud-wire')
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()
    const registration = await fetch(d.base + '/api/projects', { method: 'POST',
      headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'wire-chapter', title: 'Wire fixture', mainFile: 'chapter.qmd', format: 'qmd', actor: 'fleet:test-sender' }) })
    assert.ok(registration.ok, await registration.text())

    const completed = new Map()
    for (const name of names) {
      const before = d.recorded().length
      const receipt = await hosted(name, 'view', { project: 'wire-chapter', heading: 'Fixture' })
      assert.match(receipt.content[0].text, /mailbox_id:/)
      const inbox = await waitFor(async () => {
        const result = await hosted(name, 'inbox')
        return result.structuredContent.messages.some(row => row.metadata?.type === 'mailbox_complete') ? result : null
      }, name + ' completion')
      const messages = inbox.structuredContent.messages
      const completions = messages.filter(row => row.metadata?.type === 'mailbox_complete')
      assert.equal(completions.length, 1)
      const event = (await get('/api/events/chat/' + completions[0].id)).event
      completed.set(name, event)
      assert.equal(event.from, ids[name])
      assert.equal(event.metadata.recipient_refs?.[ids[name]], undefined, 'no phantom local refs')
      assert.equal(event.metadata.inline_attachments.length, 1)
      assert.equal(inbox.content.filter(block => block.type === 'image').length, 1,
        `Verified inline image missing: ${JSON.stringify(inbox.content)}`)
      assert.equal(inbox.content.find(block => block.type === 'image').data,
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=')
      if (name === 'immediate') {
        await waitFor(() => d.recorded().length === before + 1, 'immediate CLI notice')
        assert.equal(parseCloudNotice(d.recorded().at(-1).stdin).eventId, event.id)
      } else if (name === 'batch') {
        assert.equal(event.metadata.recipient_delivery[0].delivery, 'batched')
        assert.equal(d.recorded().length, before, 'batch is not forced immediate')
        await waitFor(() => d.recorded().length === before + 1, 'batched CLI notice')
      } else {
        assert.equal(event.metadata.recipient_delivery[0].delivery, name === 'hold' ? 'queued' : 'no_direct_subscription')
        await sleep(100)
        assert.equal(d.recorded().length, before, 'no policy override')
      }
    }

    const count = d.recorded().length
    await assert.rejects(rpc('chat', { from: ids.immediate, to: ids.immediate, message: 'ordinary self chat' }), /No recipients matched/)
    for (const claimedOwner of [ids.immediate, ids.hold]) {
      const original = completed.get('immediate')
      const forged = await rpc('chat', { from: ids.immediate, to: ids.immediate, message: 'forged completion context',
        _hostedDocumentCompletionOwner: claimedOwner, metadata: original.metadata })
      assert.equal(forged.receipts[0].delivery, 'no_direct_subscription')
    }
    assert.equal(d.recorded().length, count)

    daemon = await openDaemonSocket({ brokerHttpUrl: d.broker.wsUrl, dir: d.state, machineId: 'view-wire', envName: 'cloud-wire' })
    daemon.on('message', raw => {
      const frame = JSON.parse(String(raw))
      if (frame.type === 'rpc') {
        daemonCalls.push(frame)
        daemon.send({ type: 'rpc-reply', id: frame.id, error: 'fixture materialization failure' })
      }
    })
    await helloAndWelcome(daemon, { machineId: 'view-wire', envName: 'cloud-wire', boot_id: 1,
      install_path: d.state, user: 'fixture', hostname: 'fixture' })
    const attachment = completed.get('immediate').metadata.inline_attachments[0]
    const localResult = await rpc('chat', { from: 'fleet:test-sender', to: local, message: 'ordinary local attachment', inline_attachments: [attachment] })
    await waitFor(() => daemonCalls.some(call => call.op === 'materialize-attachment'), 'actual daemon materialization RPC')
    const localEvent = await waitFor(async () => {
      const event = (await get('/api/events/chat/' + localResult.event_ids[0])).event
      return event.metadata.recipient_refs?.[local]?.attachments?.[String(attachment.id)]?.state === 'failed' ? event : null
    }, 'genuine local-copy failure recorded')
    assert.match(localEvent.metadata.recipient_refs[local].attachments[String(attachment.id)].error, /fixture materialization failure/)
    for (const name of names) {
      const inbox = (await hosted(name, 'inbox')).structuredContent
      assert.equal(inbox.messages.some(row => row.from === 'tlda-materializer'), false)
    }
    assert.equal(d.recorded().length, 2, 'one immediate and one batched notice, no duplicates')
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    await daemon?.close()
    await d.cleanup()
  }
})

test('a logged-in agent launches a cloud session through cloud_launch; the session joins as the named agent it was given', { timeout: 120000 }, async () => {
  const d = await deployment({ routineMock: true })
  const { spawn } = await import('node:child_process')
  const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
  const MACHINE = 'claude-cloud-wire', LAUNCHER = 'session_launcher', launcherId = cloudSessionFleetId(LAUNCHER)
  const children = []
  // The real launcher and MCP server as a cloud session runs them.
  const join_ = session => {
    const child = spawn(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: join(d.state, 'home-' + session), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: session, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: MACHINE } })
    child.stderrText = ''; child.stderr.on('data', chunk => { child.stderrText += chunk })
    let buffer = '', serial = 0
    const waiting = new Map()
    child.stdout.on('data', chunk => {
      buffer += chunk
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1)
        let message; try { message = JSON.parse(line) } catch { continue }
        waiting.get(message.id)?.(message); waiting.delete(message.id)
      }
    })
    child.request = (method, params) => new Promise(done => { const id = ++serial; waiting.set(id, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
    child.tool = async (name, args) => { const reply = await child.request('tools/call', { name, arguments: args }); return { text: reply.result.content.map(c => c.text).join('\n'), isError: !!reply.result.isError } }
    children.push(child)
    return child
  }
  const until = async (what, check) => {
    for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await sleep(100) }
    assert.fail(`${what} never happened`)
  }
  const joinedRow = id => d.seed(async store => { const route = await store.getAgentDaemonRoute(id); const agent = await store.getAgent(id); return route && agent && !agent.metadata.shell ? { route, agent } : null })
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account, launch: { routineId: 'trig_wirelaunch', tokenEnv: 'TLDA_LAUNCH_TOKEN' } } } })
    await d.seed(async store => {
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
      await store.upsertAgent({ id: 'fleet:holder', friendly_name: 'taken-name', human: false, dead: false })
      await store.upsertAgent({ id: 'fleet:person', friendly_name: 'person', human: true, dead: false })
    })
    const rpc = await d.start()

    // Reaching the server is not enough: a socket that has not logged in, or
    // has only reserved a shell, is refused before any session starts.
    const launchArgs = { machine: MACHINE, name: 'launched-worker', prompt: 'Your first task.' }
    await assert.rejects(rpc('cloud-launch', launchArgs), /refused: cloud-launch requires a connection logged in as a fleet agent or person/)
    await rpc('mint-shell', { agent_id: 'fleet:shell-only', kind: 'claude', shell: true })
    await assert.rejects(rpc('cloud-launch', launchArgs), /refused: cloud-launch requires a connection logged in/)
    assert.equal(d.routineFires().length, 0)
    // Nor does attaching human presence by register(human) without a login.
    await rpc('register', { agent_id: 'fleet:test-sender', name: 'test-sender', human: true })
    await assert.rejects(rpc('cloud-launch', launchArgs), /refused: cloud-launch requires a connection logged in/)
    assert.equal(d.routineFires().length, 0)

    const launcher = join_(LAUNCHER)
    await launcher.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire', version: '0' } })
    await until('the launcher joining', () => joinedRow(launcherId))
    const launched = await launcher.tool('cloud_launch', launchArgs)
    assert.equal(launched.isError, false, launched.text)
    const [fire] = d.routineFires()
    assert.equal(fire.url, 'https://api.anthropic.com/v1/claude_code/routines/trig_wirelaunch/fire')
    assert.equal(fire.headers.authorization, 'Bearer sk-ant-oat01-wire-test')
    assert.deepEqual(fire.body, { text: 'Your first task.' })
    assert.equal(d.recorded().length, 0, 'a launch runs no CLI')
    const session = 'session_launched1', id = cloudSessionFleetId(session)
    assert.match(launched.text, new RegExp(`^Launched launched-worker as ${id} in https://claude.ai/code/${session}\\.`))
    await d.seed(async store => {
      const row = await store.getAgent(id)
      assert.equal(row.friendly_name, 'launched-worker')
      assert.equal(row.metadata.cloud_session_id, session)
      assert.equal(row.metadata.cloud_machine, MACHINE)
      assert.equal(row.metadata.launched_by, launcherId, 'the launcher is the logged-in caller')
    })

    // The new session's own join finds the launched row and keeps its name.
    const worker = join_(session)
    worker.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire', version: '0' } })
    const joined = await until('the launched session joining', () => joinedRow(id))
    assert.match(worker.stderrText, new RegExp(`joined as ${id}`))
    assert.equal(joined.agent.friendly_name, 'launched-worker')
    assert.equal(joined.route.daemon_key, `${MACHINE}:cloud`)
    const chat = await rpc('chat', { from: 'fleet:test-sender', to: 'launched-worker', message: 'Second task.', _tempId: 'launched-chat' })
    const [wake] = await d.waitForCalls(1)
    assert.deepEqual(wake.argv, ['-p', '--cloud', session, '--output-format', 'json'])
    assert.equal(parseCloudNotice(wake.stdin).eventId, chat.event_ids[0])

    // Refusals fire nothing; a refused fire claims no row.
    for (const [args, pattern] of [
      [{ ...launchArgs, name: 'other-worker', machine: 'claude-cloud-typo' }, /refused: "claude-cloud-typo" is not a configured cloud machine \(server.yaml cloudMachines: claude-cloud-wire\)/],
      [{ ...launchArgs, name: 'taken-name' }, /refused: name "taken-name" is unavailable/],
    ]) {
      const refused = await launcher.tool('cloud_launch', args)
      assert.equal(refused.isError, true); assert.match(refused.text, pattern)
    }
    assert.equal(d.routineFires().length, 1, 'a refused launch never fires')
    const failed = await launcher.tool('cloud_launch', { ...launchArgs, name: 'failed-worker', prompt: 'FAIL please' })
    assert.match(failed.text, /refused: routine trig_wirelaunch for claude-cloud-wire answered HTTP 401 authentication_error; no session was created$/)
    await d.seed(async store => assert.deepEqual(await store.getLiveAgentsByFriendlyName('failed-worker'), [], 'a failed launch claims no row'))

    // A person who logged in by name may launch, and is recorded as the launcher.
    await rpc('login', { name: 'person' })
    const byPerson = await rpc('cloud-launch', { ...launchArgs, name: 'person-worker' })
    assert.equal(byPerson.launched_by, 'fleet:person')
    // Reserving another identity on that socket ends the login: the launch is
    // not attributed to the person it no longer speaks for. Logging in again
    // restores it.
    await rpc('mint-shell', { agent_id: 'fleet:reserved-after-login', kind: 'claude', shell: true })
    await assert.rejects(rpc('cloud-launch', { ...launchArgs, name: 'stale-worker' }), /refused: cloud-launch requires a connection logged in/)
    await rpc('login', { name: 'person' })
    assert.equal((await rpc('cloud-launch', { ...launchArgs, name: 'relogin-worker' })).launched_by, 'fleet:person')
  } catch (error) {
    error.message += '\nLauncher stderr:\n' + children.map(child => child.stderrText).join('\n---\n') + '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await d.cleanup()
  }
})

test('a login that lands while a person register is pending does not survive the register', { timeout: 60000 }, async () => {
  // The register's store write is held so the login runs inside it; frames on
  // one socket are handled concurrently, so this ordering occurs in production.
  const d = await deployment({ preload: `import { FleetStore } from ${JSON.stringify(join(repo, 'server/lib/fleet-store.mjs'))}
const upsert = FleetStore.prototype.upsertAgent
FleetStore.prototype.upsertAgent = async function (agent, ...rest) {
  if (agent?.id === 'fleet:slow-human' && agent.human) await new Promise(done => setTimeout(done, 1500))
  return upsert.call(this, agent, ...rest)
}
` })
  const MACHINE = 'claude-cloud-wire'
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    await d.seed(store => store.upsertAgent({ id: 'fleet:person', friendly_name: 'person', human: true, dead: false }))
    const rpc = await d.start()
    const register = rpc('register', { agent_id: 'fleet:slow-human', name: 'slow-human', human: true })
    await sleep(300)
    await rpc('login', { name: 'person' })
    await register
    await assert.rejects(rpc('cloud-launch', { machine: MACHINE, name: 'raced-worker', prompt: 'x' }), /refused: cloud-launch requires a connection logged in/)
    assert.equal(d.recorded().length, 0, 'no session was started')
    assert.equal(d.routineFires().length, 0)
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log(); throw error
  } finally { await d.cleanup() }
})

test('one owner token routes two sessions, preserves the old seat and refuses unknown or absent sessions', { timeout: 60000 }, async () => {
  const d = await deployment()
  const agents = [[WORKER, SESSION], ['fleet:second-worker', 'session_second']]
  try {
    d.configure(agents.map(([id, session]) => ({ ...d.binding(id, session), fleetChat: { mode: 'local' }, fleetRead: true })))
    await d.seed(async store => {
      for (const [id] of agents) {
        await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false })
        await store.ensureSubscription({ owner: id, query: 'to:me', notificationPolicy: 'immediate' })
      }
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()
    for (const [id, session] of agents) {
      const bridge = createHostedBridge({ server: d.base, thread: session, token: d.env.CLOUD_WORKER_TOKEN })
      await bridge.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } })
      const call = (name, args = {}) => bridge.handle({ method: 'tools/call', params: { name, arguments: args } })
      assert.deepEqual((await call('hosted_binding')).structuredContent, { recipient_id: id, hosted_thread_id: session })
      const sent = (await call('chat', { to: 'fleet:test-sender', message: 'Own session ' + session, request_id: 'session-send' })).structuredContent
      const received = await rpc('my-task', { agent: 'fleet:test-sender' })
      assert.equal(received.messages.find(row => row.id === sent.event_ids[0])?.from, id)
      const input = await rpc('chat', { from: 'fleet:test-sender', to: id, message: 'Own inbox ' + session, _tempId: session })
      const inbox = (await call('inbox')).structuredContent
      assert.ok(inbox.messages.some(row => row.id === input.event_ids[0]))
      assert.deepEqual((await call('ack_inbox', { fetched_receipt: inbox.fetched_receipt, event_ids: input.event_ids })).structuredContent.event_ids, input.event_ids)
      const turn = await reportHook({ hook_event_name: 'Stop', prompt_id: 'session-prompt' }, { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: session, TLDA_FLEET_SERVER: d.base, TLDA_HOSTED_RECIPIENT: WORKER, TLDA_HOSTED_TOKEN: d.env.CLOUD_WORKER_TOKEN })
      assert.equal(turn.recipient_id, id)
    }
    const calls = await d.waitForCalls(2)
    assert.deepEqual(calls.map(call => call.argv[2]), agents.map(([, session]) => session))
    // A valid request whose session is absent or unknown is refused with 403:
    // the bearer authenticated an owner, and a 401 would tell an MCP client to
    // re-authenticate, which a static bearer cannot (dea1795a). A bearer that
    // authenticates no owner is still 401.
    const { MCP_VERSION } = await import('./hosted-events.mjs')
    const hostedRequest = (token, thread) => fetch(d.base + '/mcp/hosted', { method: 'POST', signal: AbortSignal.timeout(5000), headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'hosted_binding',
      ...(thread ? { 'X-Tlda-Hosted-Thread': thread } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hosted_binding', arguments: {}, _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'wire', version: '0' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) })
    for (const thread of [undefined, 'session_unknown']) {
      const refused = await hostedRequest(d.env.CLOUD_WORKER_TOKEN, thread)
      assert.equal(refused.status, 403, `session ${thread ?? '(none)'}: ${await refused.text()}`)
      assert.equal(refused.headers.get('www-authenticate'), null)
    }
    const unauthenticated = await hostedRequest('not-a-worker-token', agents[0][1])
    assert.equal(unauthenticated.status, 401)
    assert.equal(unauthenticated.headers.get('www-authenticate'), 'Bearer')
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log(); throw error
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
  const pair = (accountContext, cloud = true) => ({ namespace: 'n', callbackOrigins: [], bindings: [
    { recipientId: 'fleet:a', hostedThreadId: 'session_a', tokenEnv: 'SHARED', claudeCloud: { mode: 'cli', accountContext: '/owner' } },
    { recipientId: 'fleet:b', hostedThreadId: 'session_b', tokenEnv: 'SHARED', ...(cloud ? { claudeCloud: { mode: 'cli', accountContext } } : {}) }] })
  assert.ok(validateHostedEventsConfig(pair('/owner')))
  assert.throws(() => validateHostedEventsConfig(pair('/other')), /shared only/)
  assert.throws(() => validateHostedEventsConfig(pair('/owner', false)), /shared only/)
})

test('a Claude cloud session joins as an ordinary agent over the fleet socket and is woken in its session', { timeout: 120000 }, async () => {
  const d = await deployment()
  const { spawn } = await import('node:child_process')
  const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
  const MACHINE = 'claude-cloud-wire', OTHER = 'claude-cloud-other', JOIN = 'session_joinwire', id = cloudSessionFleetId(JOIN)
  const children = []
  // The real launcher and the real ordinary MCP server it loads, as setup.sh
  // registers them, against this disposable server. Gating off, as deployed.
  const launch = () => {
    const child = spawn(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: join(d.state, 'home'), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: JOIN, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: MACHINE } })
    child.stderrText = ''; child.stderr.on('data', chunk => { child.stderrText += chunk })
    children.push(child)
    return child
  }
  const until = async (what, check, tries = 200) => {
    for (let i = 0; i < tries; i++) { const value = await check(); if (value) return value; await sleep(100) }
    assert.fail(`${what} never happened`)
  }
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account }, [OTHER]: { provider: 'claude', accountContext: '/accounts/other' } } })
    await d.seed(async store => {
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
      await store.upsertAgent({ id: cloudSessionFleetId('session_taken'), friendly_name: 'unrelated', human: false, dead: false })
      await store.upsertAgent({ id: cloudSessionFleetId('session_retired'), friendly_name: 'retired', human: false, dead: true, metadata: { cloud_session_id: 'session_retired' } })
    })
    const rpc = await d.start()

    assert.deepEqual(await rpc('cloud-identity', { session_id: JOIN, machine: MACHINE }), { ok: true, agent_id: id, joined: false })
    const first = launch()
    const read = async () => d.seed(async store => ({ agent: await store.getAgent(id), route: await store.getAgentDaemonRoute(id) }))
    const joined = await until('the session joining and logging in', async () => { const row = await read(); return row.route && !row.agent?.metadata?.shell ? row : null })
    assert.match(first.stderrText, new RegExp(`joined as ${id}`), first.stderrText)
    assert.equal(joined.route.daemon_key, `${MACHINE}:cloud`)
    assert.equal(joined.agent.metadata.cloud_session_id, JOIN)
    assert.equal(joined.agent.metadata.kind, 'claude')
    assert.equal(joined.agent.metadata.cloud_machine, MACHINE)

    // A chat queues a turn into the session itself, under the account, even
    // though the agent's MCP socket is open; the receipt says queued, not notified.
    const chat = await rpc('chat', { from: 'fleet:test-sender', to: id, message: 'Joined cloud worker, please check in.', _tempId: 'cloud-join-chat' })
    const [call] = await d.waitForCalls(1)
    assert.ok(call, 'the joined session was never dispatched to:\n' + d.log())
    assert.deepEqual(call.argv, ['-p', '--cloud', JOIN, '--output-format', 'json'])
    assert.equal(call.env.CLAUDE_CONFIG_DIR, d.account)
    assert.equal(parseCloudNotice(call.stdin).eventId, chat.event_ids[0])
    assert.equal(chat.receipts[0].delivery, 'queued')

    // The same session starting again confirms the id recorded at its join
    // before serving; nothing is minted again.
    first.kill('SIGTERM')
    const second = launch()
    await until('the session confirming its recorded identity', () => /server confirms /.test(second.stderrText))
    assert.match(second.stderrText, new RegExp(`server confirms ${id}; serving`))

    // A derived id never takes over a row that is not that session's, and a
    // retired one is not revived by its session coming back.
    await assert.rejects(rpc('cloud-identity', { session_id: 'not-a-session', machine: MACHINE }), /cloud session id/)
    await assert.rejects(rpc('cloud-identity', { session_id: JOIN, machine: 'claude-cloud-typo' }), /claude-cloud-typo\W* is not a configured cloud machine/)
    await assert.rejects(rpc('cloud-identity', { session_id: 'session_taken', machine: MACHINE }), /did not join from cloud session/)
    await assert.rejects(rpc('cloud-identity', { session_id: 'session_retired', machine: MACHINE }), /was retired/)
    await assert.rejects(rpc('mint-shell', { agent_id: 'fleet:test-sender', kind: 'claude', shell: true, metadata: { cloud_session_id: 'session_other', cloud_machine: MACHINE } }), /joins as/)
    // A rejoin cannot move the agent to another account. A joined worker that
    // names another machine is first checked against both accounts' native
    // ownership (a41909be); OTHER's credential cannot be read here, so the
    // check refuses and the association, route and machine stay as they were.
    await assert.rejects(rpc('cloud-identity', { session_id: JOIN, machine: OTHER }), /association unchanged/)
    const unmoved = await read()
    assert.equal(unmoved.agent.metadata.cloud_machine, MACHINE)
    assert.equal(unmoved.route.daemon_key, `${MACHINE}:cloud`)
    await assert.rejects(rpc('mint-shell', { agent_id: id, kind: 'claude', shell: true, metadata: { cloud_session_id: JOIN, cloud_machine: OTHER } }), /joined under cloud machine/)
  } catch (error) {
    error.message += '\nLauncher stderr:\n' + children.map(child => child.stderrText).join('\n---\n') + '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await d.cleanup()
  }
})

test('a row migrated from a hosted binding rejoins under its own id and is woken as an ordinary cloud agent', { timeout: 120000 }, async () => {
  const d = await deployment()
  const { spawn } = await import('node:child_process')
  const MACHINE = 'claude-cloud-wire', MIGRATED = 'fleet:migrated-worker', SESSION_M = 'session_migratedwire'
  const children = []
  const launch = () => {
    const child = spawn(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: join(d.state, 'home'), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: SESSION_M, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: MACHINE } })
    child.stderrText = ''; child.stderr.on('data', chunk => { child.stderrText += chunk })
    children.push(child)
    return child
  }
  const until = async (what, check) => {
    for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await sleep(100) }
    assert.fail(`${what} never happened`)
  }
  try {
    // As migrate-hosted-bindings.mjs --apply leaves it, with the binding removed.
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    await d.seed(async store => {
      await store.upsertAgent({ id: MIGRATED, friendly_name: 'migrated-worker', human: false, dead: false, metadata: { kind: 'claude', mintSubscriptionsWrittenAt: '2026-10-23T00:00:00.000Z' } })
      await store.ensureSubscription({ owner: MIGRATED, query: 'to:me', notificationPolicy: 'immediate' })
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
      const { migrateHostedBindings } = await import('../../scripts/claude-cloud-worker/migrate-hosted-bindings.mjs')
      await migrateHostedBindings({ apply: true, fleetStore: store, log: () => {}, serverConfig: { cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } },
        hostedEvents: { namespace: 'cloud-wire', callbackOrigins: [], bindings: [d.binding(MIGRATED, SESSION_M)] } } })
    })
    const subscriptions = async () => d.seed(async store => (await store.getSubscriptionsByOwner(MIGRATED)).map(row => row.query).sort())
    const before = await subscriptions()
    const rpc = await d.start()

    assert.deepEqual(await rpc('cloud-identity', { session_id: SESSION_M, machine: MACHINE }), { ok: true, agent_id: MIGRATED, joined: true })
    const first = launch()
    const routed = await until('the migrated row logging in', async () => {
      const route = await d.seed(store => store.getAgentDaemonRoute(MIGRATED))
      return route?.daemon_key === `${MACHINE}:cloud` ? route : null
    })
    assert.ok(routed)
    assert.match(first.stderrText, new RegExp(`rejoined as ${MIGRATED}`), first.stderrText)
    assert.equal((await d.seed(store => store.getAgent(MIGRATED))).friendly_name, 'migrated-worker')
    assert.deepEqual(await subscriptions(), before, 'a rejoin does not re-send default subscriptions')

    const chat = await rpc('chat', { from: 'fleet:test-sender', to: MIGRATED, message: 'Migrated wake.', _tempId: 'cloud-migrated-chat' })
    const [call] = await d.waitForCalls(1)
    assert.deepEqual(call.argv, ['-p', '--cloud', SESSION_M, '--output-format', 'json'])
    assert.equal(call.env.CLAUDE_CONFIG_DIR, d.account)
    let traced = []
    for (let i = 0; i < 100 && !traced.some(entry => /notify$/.test(entry.operation)); i++) {
      traced = (await (await fetch(d.base + '/api/diagnostics/control-plane-traces?trace_id=' + encodeURIComponent(chat.trace_id), { headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW } })).json()).trace.events
      await sleep(50)
    }
    assert.ok(traced.some(entry => entry.operation === 'cloud-machine.notify'), JSON.stringify(traced.map(entry => entry.operation)))

    // Its id is not the one the session derives, so a later start must serve
    // under the id the server gave it, not a local derivation.
    const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
    assert.notEqual(cloudSessionFleetId(SESSION_M), MIGRATED)
    first.kill('SIGTERM')
    const second = launch()
    await until('the migrated row confirming its recorded identity', () => /server confirms /.test(second.stderrText))
    assert.match(second.stderrText, new RegExp(`server confirms ${MIGRATED}; serving`))
  } catch (error) {
    error.message += '\nLauncher stderr:\n' + children.map(child => child.stderrText).join('\n---\n') + '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await d.cleanup()
  }
})

test('a first join interrupted after its claim is completed by the next start, not skipped', { timeout: 120000 }, async () => {
  const d = await deployment()
  const { spawn } = await import('node:child_process')
  const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
  const MACHINE = 'claude-cloud-wire', SESSION_I = 'session_interruptedwire', id = cloudSessionFleetId(SESSION_I)
  let child
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    // Exactly what the claim writes before mint-shell runs.
    await d.seed(store => store.upsertAgent({ id, friendly_name: null, labels: [], human: false, dead: false, metadata: { kind: 'claude', shell: true, cloud_session_id: SESSION_I, cloud_machine: MACHINE } }))
    const rpc = await d.start()
    assert.deepEqual(await rpc('cloud-identity', { session_id: SESSION_I, machine: MACHINE }), { ok: true, agent_id: id, joined: false })
    child = spawn(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: join(d.state, 'home'), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: SESSION_I, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: MACHINE } })
    child.stderrText = ''; child.stderr.on('data', chunk => { child.stderrText += chunk })
    let row = null
    for (let i = 0; i < 200 && !row; i++) {
      const agent = await d.seed(store => store.getAgent(id))
      if (agent?.metadata?.mintSubscriptionsWrittenAt && !agent.metadata.shell) row = agent
      else await sleep(100)
    }
    assert.ok(row, 'the interrupted join was never completed:\n' + child.stderrText)
    assert.match(child.stderrText, new RegExp(`tlda cloud join: joined as ${id}`))
    assert.ok(row.friendly_name, 'the reservation that was interrupted now names the agent')
    assert.ok((await d.seed(store => store.getSubscriptionsByOwner(id))).length > 0, 'and writes its subscriptions')
    assert.deepEqual(await rpc('cloud-identity', { session_id: SESSION_I, machine: MACHINE }), { ok: true, agent_id: id, joined: true })
  } catch (error) {
    error.message += '\nLauncher stderr:\n' + (child?.stderrText || '') + '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    child?.kill('SIGTERM')
    await d.cleanup()
  }
})

test('operator correction verifies ownership, preserves identity/mail and survives an older client login', { timeout: 60000 }, async () => {
  const d = await deployment({ preload: `
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://api.anthropic.com/v1/code/sessions/')) return originalFetch(url, options);
  return options.headers.authorization === 'Bearer target-native'
    ? new Response(JSON.stringify({ response_shape: { id: 'cse_correctwire' } }), { status: 200 })
    : new Response(null, { status: 404 });
};` })
  const from = 'claude-cloud-from', to = 'claude-cloud-to', id = 'fleet:correctwire', session = 'session_correctwire'
  const target = join(d.state, 'target-account'); mkdirSync(target)
  for (const [root, token] of [[d.account, 'current-native'], [target, 'target-native']]) {
    writeFileSync(join(root, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, scopes: ['user:sessions:claude_code'] } }), { mode: 0o600 })
  }
  try {
    d.configure(undefined, { cloudMachines: { [from]: { provider: 'claude', accountContext: d.account }, [to]: { provider: 'claude', accountContext: target } } })
    await d.seed(async store => {
      await store.upsertAgent({ id, friendly_name: 'correctwire', human: false, dead: false,
        metadata: { kind: 'claude', cloud_session_id: session, cloud_machine: from, mintSubscriptionsWrittenAt: '2026-10-23T00:00:00Z', retained: true } })
      await store.setAgentDaemonRoute(id, `${from}:cloud`)
      await store.ensureSubscription({ owner: id, query: 'to:me', notificationPolicy: 'immediate' })
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    let rpc = await d.start()
    const correction = { agent_id: id, session_id: session, from_machine: from, to_machine: to }
    await assert.rejects(rpc('cloud-reassociate', { ...correction, apply: true }), /operator admission/)
    await d.stop()
    rpc = await d.start({ operator: true })
    assert.equal((await rpc('cloud-reassociate', correction)).applied, false)
    assert.equal((await rpc('resolve-agent', { agent: id })).agent.metadata.cloud_machine, from)
    assert.equal((await rpc('cloud-reassociate', { ...correction, apply: true })).applied, true)
    // The old client route must not silently undo the verified correction.
    const login = await rpc('login', { agent_id: id, machine_id: from, env_name: 'cloud', kind: 'claude' })
    assert.equal(login.agent.route_daemon_key, `${to}:cloud`)
    assert.equal(login.agent.metadata.retained, true)
    await assert.rejects(rpc('login', { agent_id: id, machine_id: from, env_name: 'cloud', metadata: { cloud_machine: from } }), /cannot change a joined cloud account/)
    assert.equal((await rpc('cloud-identity', { session_id: session, machine: from })).agent_id, id)
    assert.equal((await rpc('cloud-identity', { session_id: session, machine: to })).agent_id, id)
    const chat = await rpc('chat', { from: 'fleet:test-sender', to: id, message: 'Use the corrected account.', _tempId: 'corrected-account-chat' })
    const [call] = await d.waitForCalls(1)
    assert.equal(call.env.CLAUDE_CONFIG_DIR, target)
    assert.deepEqual(call.argv, ['-p', '--cloud', session, '--output-format', 'json'])
    assert.equal(parseCloudNotice(call.stdin).eventId, chat.event_ids[0])
  } finally { await d.cleanup() }
})

test('rollback: a migrated row whose binding is restored wakes through the binding, not the cloud route', { timeout: 60000 }, async () => {
  const d = await deployment()
  const MACHINE = 'claude-cloud-wire', ROW = 'fleet:rolled-back', SESSION_R = 'session_rolledback'
  try {
    d.configure([d.binding(ROW, SESSION_R)], { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    await d.seed(async store => {
      // As migration and a join leave it: session and machine recorded, route set.
      await store.upsertAgent({ id: ROW, friendly_name: 'rolled-back', human: false, dead: false, metadata: { kind: 'claude', cloud_session_id: SESSION_R, cloud_machine: MACHINE, mintSubscriptionsWrittenAt: '2026-10-23T00:00:00.000Z' } })
      await store.setAgentDaemonRoute(ROW, `${MACHINE}:cloud`)
      await store.ensureSubscription({ owner: ROW, query: 'to:me', notificationPolicy: 'immediate' })
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()
    const chat = await rpc('chat', { from: 'fleet:test-sender', to: ROW, message: 'Rolled back.', _tempId: 'cloud-rollback-chat' })
    const [call] = await d.waitForCalls(1)
    assert.deepEqual(call.argv, ['-p', '--cloud', SESSION_R, '--output-format', 'json'])
    let traced = []
    for (let i = 0; i < 100 && !traced.some(entry => /notify$/.test(entry.operation)); i++) {
      traced = (await (await fetch(d.base + '/api/diagnostics/control-plane-traces?trace_id=' + encodeURIComponent(chat.trace_id), { headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW } })).json()).trace.events
      await sleep(50)
    }
    assert.ok(traced.some(entry => entry.operation === 'hosted-event.notify'), JSON.stringify(traced.map(entry => entry.operation)))
    assert.ok(!traced.some(entry => entry.operation === 'cloud-machine.notify'))
    await sleep(300)
    assert.equal(d.recorded().length, 1, 'one wake, not one per route')
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally { await d.cleanup() }
})

test('lifecycle wake of a Claude cloud agent queues a turn into its session instead of spawning through a daemon', { timeout: 60000 }, async () => {
  const d = await deployment()
  const MACHINE = 'claude-cloud-wire', ID = 'fleet:cloudwake', SESSION_W = 'session_cloudwake'
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    await d.seed(async store => {
      // As a join leaves it. No subscription, so the chat below is mail the
      // agent has not been told about: only the wake can start its turn.
      await store.upsertAgent({ id: ID, friendly_name: 'cloudwake', human: false, dead: false, metadata: { kind: 'claude', cloud_session_id: SESSION_W, cloud_machine: MACHINE, mintSubscriptionsWrittenAt: '2026-10-23T00:00:00.000Z' } })
      await store.setAgentDaemonRoute(ID, `${MACHINE}:cloud`)
      await store.upsertAgent({ id: 'fleet:person', friendly_name: 'person', human: true, dead: false })
    })
    const rpc = await d.start()
    await rpc('login', { name: 'person' })
    const chat = await rpc('chat', { from: 'fleet:person', to: ID, message: 'Waiting for you.', _tempId: 'cloud-wake-chat' })
    await sleep(300)
    assert.equal(d.recorded().length, 0, 'the chat itself queued no turn')
    // The payload the MCP lifecycle tool sends for action "wake".
    const woken = await rpc('spawn', { agent: 'cloudwake', fresh: false, await_ready: true })
    assert.equal(woken.ok, true, JSON.stringify(woken))
    assert.equal(woken.channel, 'claude-cloud-cli')
    assert.equal(woken.status, 'queued')
    const [call] = await d.waitForCalls(1)
    assert.deepEqual(call.argv, ['-p', '--cloud', SESSION_W, '--output-format', 'json'])
    assert.equal(parseCloudNotice(call.stdin).eventId, chat.event_ids[0])
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally { await d.cleanup() }
})

test('a file chatted to a daemonless cloud agent is read by its own session, verified, and shown to whoever is shown the message', { timeout: 120000 }, async () => {
  const d = await deployment()
  const { spawn } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const { existsSync: exists, readdirSync, unlinkSync } = await import('node:fs')
  const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
  const MACHINE = 'claude-cloud-wire', RECIPIENT = 'session_attachrecipient', OTHER = 'session_attachother'
  const SUBSCRIBER = 'session_attachsubscriber', TAPPER = 'session_attachtapper'
  const recipient = cloudSessionFleetId(RECIPIENT), other = cloudSessionFleetId(OTHER), local = 'fleet:local-attach'
  const subscriber = cloudSessionFleetId(SUBSCRIBER), tapper = cloudSessionFleetId(TAPPER)
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  const children = []
  // The real launcher and ordinary MCP server, as a cloud session runs them.
  const join_ = session => {
    const child = spawn(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs')], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: join(d.state, 'home-' + session), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: session, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: MACHINE } })
    child.stderrText = ''; child.stderr.on('data', chunk => { child.stderrText += chunk })
    let buffer = '', serial = 0
    const waiting = new Map()
    child.stdout.on('data', chunk => {
      buffer += chunk
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1)
        let message; try { message = JSON.parse(line) } catch { continue }
        waiting.get(message.id)?.(message); waiting.delete(message.id)
      }
    })
    child.request = (method, params) => new Promise(done => { const id = ++serial; waiting.set(id, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
    child.tool = async (name, args) => { const reply = await child.request('tools/call', { name, arguments: args }); return { text: reply.result.content.filter(c => c.type === 'text').map(c => c.text).join('\n'), isError: !!reply.result.isError } }
    children.push(child)
    return child
  }
  const until = async (what, check) => {
    for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await sleep(100) }
    assert.fail(`${what} never happened`)
  }
  const upload = async (name, bytes) => {
    const response = await fetch(d.base + '/api/upload', { method: 'POST', body: bytes, signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW, 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name) } })
    assert.equal(response.status, 200)
    const value = await response.json()
    return { value, attachment: { type: 'file', name, url: d.base + value.url, sha256: sha256(bytes), size: bytes.length, mimeType: 'application/octet-stream' } }
  }
  const refOf = (eventId, agentId, attachmentId = 0) => d.seed(async store => (await store.getEventById(eventId))?.metadata?.recipient_refs?.[agentId]?.attachments?.[String(attachmentId)] || null)
  const refsRoot = session => join(d.state, 'home-' + session, '.config', 'tlda', 'inbox-refs')
  const filesUnder = dir => exists(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => entry.name) : []
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { [MACHINE]: { provider: 'claude', accountContext: d.account } } })
    await d.seed(async store => {
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
      // A local agent whose daemon is down: a real outage, not a cloud route.
      await store.upsertAgent({ id: local, friendly_name: 'local-attach', human: false, dead: false })
      await store.setAgentDaemonRoute(local, 'attach-wire:cloud-wire')
      // Readers the messages are not addressed to: a daemonless subscriber, a
      // daemonless tap reader, and the local agent (daemon down) subscribed too.
      store.addSubscription({ owner: subscriber, query: 'from:test-sender', notificationPolicy: 'immediate', createdBy: subscriber, adapter: 'test' })
      const tap = store.addWiretap(tapper, 'from:test-sender', null)
      store.addSubscription({ owner: tapper, query: 'from:test-sender', notificationPolicy: 'immediate', createdBy: tapper, adapter: 'wiretap', adapterId: tap.id })
      store.addSubscription({ owner: local, query: 'from:test-sender', notificationPolicy: 'immediate', createdBy: local, adapter: 'test' })
      // Observers that get no ref at send: a human, a dead agent, and the
      // outsider's subscription whose policy makes no delivery decision.
      // Both on a cloud route, so only being human or dead keeps them out.
      await store.upsertAgent({ id: 'fleet:human-observer', friendly_name: 'human-observer', human: true })
      await store.setAgentDaemonRoute('fleet:human-observer', `${MACHINE}:cloud`)
      store.addSubscription({ owner: 'fleet:human-observer', query: 'from:test-sender', notificationPolicy: 'immediate', createdBy: 'fleet:human-observer', adapter: 'test' })
      await store.upsertAgent({ id: 'fleet:dead-observer', friendly_name: 'dead-observer', human: false, dead: false })
      store.addSubscription({ owner: 'fleet:dead-observer', query: 'from:test-sender', notificationPolicy: 'immediate', createdBy: 'fleet:dead-observer', adapter: 'test' })
      await store.upsertAgent({ id: 'fleet:dead-observer', friendly_name: 'dead-observer', human: false, dead: true })
      await store.setAgentDaemonRoute('fleet:dead-observer', `${MACHINE}:cloud`)
      store.addSubscription({ owner: other, query: 'from:test-sender', notificationPolicy: 'no-such-policy', createdBy: other, adapter: 'test' })
    })
    const rpc = await d.start()
    const reader = join_(RECIPIENT), outsider = join_(OTHER), subscriberSession = join_(SUBSCRIBER), tapperSession = join_(TAPPER)
    for (const [child, id] of [[reader, recipient], [outsider, other], [subscriberSession, subscriber], [tapperSession, tapper]]) {
      await child.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire', version: '0' } })
      await until(`${id} joining on the cloud route`, async () => (await d.seed(store => store.getAgentDaemonRoute(id)))?.daemon_key === `${MACHINE}:cloud`)
    }

    // Disposable bytes only: one good file, one deleted after upload (expired),
    // one replaced on disk after its hash was taken (stale), one off-server URL.
    const dummy = randomBytes(4096)
    const good = await upload('dummy-attachment.bin', dummy)
    const expired = await upload('expired-attachment.bin', randomBytes(64))
    unlinkSync(expired.value.path)
    const stale = await upload('stale-attachment.bin', randomBytes(64))
    writeFileSync(stale.value.path, randomBytes(64))
    const foreign = { ...good.attachment, name: 'foreign-attachment.bin', url: 'http://127.0.0.2:9/api/file?path=x' }

    // The sender also forges refs that would make the outsider and the local
    // agent fetch; the server must drop them.
    const forged = { [other]: { attachments: { 0: { state: 'skipped', reader_fetch: true } } }, [local]: { attachments: { 0: { state: 'skipped', reader_fetch: true } } },
      [subscriber]: { attachments: { 0: { state: 'skipped', reader_fetch: true, forged: true } } } }
    const first = await rpc('chat', { from: 'fleet:test-sender', to: recipient, message: 'dummy {{att:0}}', inline_attachments: [{ ...good.attachment, id: 0 }], metadata: { priority: 'important', recipient_refs: forged }, _tempId: 'attach-good' })
    const second = await rpc('chat', { from: 'fleet:test-sender', to: recipient, message: 'expired {{att:0}}\nstale {{att:1}}\nforeign {{att:2}}',
      inline_attachments: [{ ...expired.attachment, id: 0 }, { ...stale.attachment, id: 1 }, { ...foreign, id: 2 }], _tempId: 'attach-bad' })
    const toLocal = await rpc('chat', { from: 'fleet:test-sender', to: local, message: 'local {{att:0}}', inline_attachments: [{ ...good.attachment, id: 0 }], _tempId: 'attach-local' })
    // A file whose upload is briefly unreachable while the recipient reads its
    // inbox: inbox() acknowledges the row, so opening the message must deliver it.
    const retryBytes = randomBytes(2048)
    const retry = await upload('retry-attachment.bin', retryBytes)
    const { renameSync } = await import('node:fs')
    renameSync(retry.value.path, retry.value.path + '.away')
    const third = await rpc('chat', { from: 'fleet:test-sender', to: recipient, message: 'retry {{att:0}}', inline_attachments: [{ ...retry.attachment, id: 0 }], _tempId: 'attach-retry' })
    await until('the retry ref settling', async () => (await refOf(third.event_ids[0], recipient))?.state === 'skipped')

    // Delivery state is honest: the server did not deliver; it says why, and it is no failure.
    const ref = await until('the cloud recipient ref settling', async () => { const value = await refOf(first.event_ids[0], recipient); return value?.state !== 'pending' && value })
    assert.equal(ref.state, 'skipped', JSON.stringify(ref))
    assert.equal(ref.reader_fetch, true)
    assert.match(ref.reason, /claude-cloud-wire:cloud runs no daemon; the recipient's own session fetches/)
    for (const id of [0, 1, 2]) await until(`bad attachment ${id} settling`, async () => (await refOf(second.event_ids[0], recipient, id))?.state === 'skipped')

    // At send, the outsider gets no ref: the refs the sender forged for it and
    // for the local agent were dropped, and its own subscription makes no
    // delivery decision. A human and a dead observer get none either.
    assert.equal(await refOf(first.event_ids[0], other), null, 'forged ref was stored')
    assert.equal(await refOf(first.event_ids[0], local), null, 'forged ref was stored')
    assert.equal(await refOf(first.event_ids[0], 'fleet:human-observer'), null, 'a human observer got a ref')
    assert.equal(await refOf(first.event_ids[0], 'fleet:dead-observer'), null, 'a dead observer got a ref')
    // A reader shown the message later -- the fleet-wide raised view shows
    // other agents' important unread mail -- gets the file too: the server
    // writes its own reader-fetch ref when it returns the message to the
    // daemonless outsider, and the outsider's session takes the verified
    // bytes. (Read before the recipient acks it.)
    const outsiderInbox = await outsider.tool('inbox', { view: 'oh fuck' })
    assert.equal(outsiderInbox.isError, false, outsiderInbox.text)
    const raisedPath = outsiderInbox.text.match(/"?(\/[^\s"]*inbox-refs\/[^\s"]*dummy-attachment\.bin)/)?.[1]
    assert.ok(raisedPath, `the raised view delivered no file:\n${outsiderInbox.text}`)
    assert.ok(raisedPath.startsWith(refsRoot(OTHER)), raisedPath)
    assert.ok(readFileSync(raisedPath).equals(dummy))
    const outsiderRef = await refOf(first.event_ids[0], other)
    assert.equal(outsiderRef?.reader_fetch, true, JSON.stringify(outsiderRef))
    assert.match(outsiderRef.reason, /runs no daemon/)
    // And a message it was never sent nor shown at send, opened by id.
    const byId = await outsider.tool('thread', { message_id: toLocal.event_ids[0] })
    assert.equal(byId.isError, false, byId.text)
    const byIdPath = byId.text.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*dummy-attachment\.bin)/)?.[1]
    assert.ok(byIdPath, `thread(message_id) on a message opened later delivered no file:\n${byId.text}`)
    assert.ok(readFileSync(byIdPath).equals(dummy))

    // A daemonless subscriber and a daemonless tap reader are shown the message
    // too, so the server writes each of them its own reader-fetch ref (never the
    // sender's forged one), and each session takes the verified bytes. The local
    // observer has a daemon: it keeps the upload line and nothing is queued for
    // its machine.
    for (const [id, session, label] of [[subscriber, subscriberSession, SUBSCRIBER], [tapper, tapperSession, TAPPER]]) {
      const observed = await until(`${label}'s observer ref settling`, async () => { const value = await refOf(first.event_ids[0], id); return value?.state !== 'pending' && value })
      assert.equal(observed.state, 'skipped', JSON.stringify(observed))
      assert.equal(observed.reader_fetch, true)
      assert.equal(observed.forged, undefined, 'the sender\'s ref for an observer was stored')
      assert.match(observed.reason, /runs no daemon/)
      // An observer has no unread row; it reads the message by opening it.
      const seen = await session.tool('thread', { message_id: first.event_ids[0] })
      assert.equal(seen.isError, false, seen.text)
      const observedPath = seen.text.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*dummy-attachment\.bin)/)?.[1]
      assert.ok(observedPath, `${label}'s thread(message_id) shows no materialized path:\n${seen.text}`)
      assert.ok(observedPath.startsWith(refsRoot(label)), observedPath)
      assert.ok(readFileSync(observedPath).equals(dummy))
    }
    assert.equal(await refOf(first.event_ids[0], local), null, 'a daemon-routed observer gets no ref')

    // The recipient reads it through its ordinary inbox(): a local path whose bytes match.
    const inbox = await reader.tool('inbox', {})
    assert.equal(inbox.isError, false, inbox.text)
    const path = inbox.text.match(/"?(\/[^\s"]*inbox-refs\/[^\s"]*dummy-attachment\.bin)/)?.[1]
    assert.ok(path, `inbox shows no materialized path:\n${inbox.text}`)
    assert.ok(path.startsWith(refsRoot(RECIPIENT)), path)
    const received = readFileSync(path)
    assert.equal(received.length, dummy.length)
    assert.equal(sha256(received), good.attachment.sha256)
    assert.ok(received.equals(dummy))
    assert.match(inbox.text, /expired-attachment\.bin \(not delivered: fetch from the fleet server failed: HTTP 404/)
    assert.match(inbox.text, /stale-attachment\.bin \(not delivered: attachment sha256 mismatch\)/)
    assert.ok(inbox.text.includes(`foreign-attachment.bin (not delivered: the attachment is on http://127.0.0.2:9, not this reader's fleet server ${d.base}; not fetched)`), inbox.text)
    assert.doesNotMatch(inbox.text, /127\.0\.0\.2:9\/api|path=x/, 'only the origin of a refused URL is named')
    assert.match(inbox.text, /retry-attachment\.bin \(not delivered: fetch from the fleet server failed: HTTP 404/)
    assert.deepEqual(filesUnder(refsRoot(RECIPIENT)).sort(), ['dummy-attachment.bin'], 'only verified bytes land')
    renameSync(retry.value.path + '.away', retry.value.path)
    const opened = await reader.tool('thread', { message_id: third.event_ids[0] })
    assert.equal(opened.isError, false, opened.text)
    const retryPath = opened.text.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*retry-attachment\.bin)/)?.[1]
    assert.ok(retryPath, `thread(message_id) delivered no file:\n${opened.text}`)
    assert.ok(readFileSync(retryPath).equals(retryBytes))
    // An amended message keeps its files and its readers' refs: the amend
    // replaces the text, and opening it by id still delivers the file.
    const amended = await rpc('amend', { from: 'fleet:test-sender', event_id: first.event_ids[0], message: 'dummy, corrected {{att:0}}' })
    assert.equal(amended.ok, true, JSON.stringify(amended))
    const reopened = await reader.tool('thread', { message_id: first.event_ids[0] })
    assert.equal(reopened.isError, false, reopened.text)
    assert.match(reopened.text, /dummy, corrected/)
    const amendedPath = reopened.text.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*dummy-attachment\.bin)/)?.[1]
    assert.ok(amendedPath, `thread(message_id) on the amended message delivered no file:\n${reopened.text}`)
    assert.ok(readFileSync(amendedPath).equals(dummy))
    const notices = await d.seed(async store => (await store.getInboxDeliveriesLimited(recipient, 100)).filter(row => row.from === 'tlda-materializer'))
    assert.deepEqual(notices, [], 'a reader fetch is not a materialization failure')

    // A local recipient whose daemon is down stays on the daemon path: its
    // ref waits pending on a durable materialize-attachment RPC queued for
    // that daemon, with no reader fetch.
    const queued = await until('the durable RPC to the down daemon', () => d.seed(store => store.db.prepare(
      "SELECT delivery_class, destination, status FROM transport_operations WHERE operation_type = 'materialize-attachment' AND destination = ?").get('attach-wire:cloud-wire')))
    assert.deepEqual({ ...queued }, { delivery_class: 'durable', destination: 'attach-wire:cloud-wire', status: 'accepted' })
    // Only the message addressed to it: the messages it observes by subscription
    // queue nothing for its machine.
    assert.equal(await d.seed(store => store.db.prepare(
      "SELECT COUNT(*) AS n FROM transport_operations WHERE operation_type = 'materialize-attachment' AND destination = ?").get('attach-wire:cloud-wire').n), 1,
      'a daemon-routed observer\'s machine was asked to copy a file it was only shown')
    // A reader with a daemon that opens a message it was not sent is shown the
    // upload: opening it writes nothing to the message.
    const before = await d.seed(async store => JSON.stringify((await store.getEventById(first.event_ids[0])).metadata))
    await rpc('login', { agent_id: local, daemon_key: 'attach-wire:cloud-wire' })
    const openedByDaemonReader = await rpc('event-by-id', { event_id: first.event_ids[0] })
    assert.ok(openedByDaemonReader.event, JSON.stringify(openedByDaemonReader))
    assert.equal(await d.seed(async store => JSON.stringify((await store.getEventById(first.event_ids[0])).metadata)), before, 'a daemon reader\'s open wrote to the message')
    const localRef = await refOf(toLocal.event_ids[0], local)
    assert.equal(localRef?.state, 'pending', JSON.stringify(localRef))
    assert.equal(localRef.reader_fetch, undefined)
  } catch (error) {
    error.message += '\nLauncher stderr:\n' + children.map(child => child.stderrText).join('\n---\n') + '\nDisposable unified-server log:\n' + d.log()
    throw error
  } finally {
    for (const child of children) child.kill('SIGTERM')
    await d.cleanup()
  }
})

test('a hosted-adapter recipient reads a chatted file through its attachment tool; a fleetRead binding reads it too; a binding that cannot read it and bad uploads fail closed', { timeout: 60000 }, async () => {
  const d = await deployment()
  const { createHash } = await import('node:crypto')
  const { unlinkSync } = await import('node:fs')
  const OUTSIDER = 'fleet:hosted-outsider', HISTORIAN = 'fleet:hosted-historian'
  d.env.OUTSIDER_TOKEN = randomBytes(32).toString('hex')
  d.env.HISTORIAN_TOKEN = randomBytes(32).toString('hex')
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
  const call = async (token, tool, args) => {
    const response = await fetch(d.base + '/mcp/hosted', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': tool },
      body: JSON.stringify({ jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'wire-attach', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) })
    return { status: response.status, body: await response.json() }
  }
  const upload = async (name, bytes) => {
    const response = await fetch(d.base + '/api/upload', { method: 'POST', body: bytes, signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + d.env.TLDA_TOKEN_RW, 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name) } })
    assert.equal(response.status, 200)
    const value = await response.json()
    return { value, attachment: { type: 'file', name, url: d.base + value.url, sha256: sha256(bytes), size: bytes.length, mimeType: 'application/octet-stream' } }
  }
  const refOf = (eventId, agentId, id) => d.seed(async store => (await store.getEventById(eventId))?.metadata?.recipient_refs?.[agentId]?.attachments?.[String(id)] || null)
  try {
    // The historian has fleetRead: thread/search can show it any event, though its inbox shows none of these.
    d.configure([d.binding(WORKER), { ...d.binding(OUTSIDER, 'session_outsider'), tokenEnv: 'OUTSIDER_TOKEN', claudeCloud: { mode: 'cli', accountContext: join(d.state, 'outsider-account') } },
      { ...d.binding(HISTORIAN, 'session_historian'), tokenEnv: 'HISTORIAN_TOKEN', fleetRead: true, claudeCloud: { mode: 'cli', accountContext: join(d.state, 'historian-account') } }])
    mkdirSync(join(d.state, 'outsider-account')); mkdirSync(join(d.state, 'historian-account'))
    await d.seed(async store => {
      for (const id of [WORKER, OUTSIDER, HISTORIAN]) await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false })
      await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
    })
    const rpc = await d.start()

    // Disposable bytes: good, deleted after upload (expired), replaced on disk (stale), off-server URL.
    const dummy = randomBytes(4096)
    const good = await upload('dummy-attachment.bin', dummy)
    const expired = await upload('expired-attachment.bin', randomBytes(64))
    unlinkSync(expired.value.path)
    const stale = await upload('stale-attachment.bin', randomBytes(64))
    writeFileSync(stale.value.path, randomBytes(64))
    const foreign = { ...good.attachment, name: 'foreign-attachment.bin', url: 'http://127.0.0.2:9' + new URL(good.attachment.url).pathname + new URL(good.attachment.url).search }
    const sent = await rpc('chat', { from: 'fleet:test-sender', to: WORKER, message: 'files {{att:0}} {{att:1}} {{att:2}} {{att:3}} {{att:4}}', _tempId: 'hosted-attach',
      inline_attachments: [{ ...good.attachment, id: 0 }, { ...expired.attachment, id: 1 }, { ...stale.attachment, id: 2 }, { ...foreign, id: 3 }, { ...good.attachment, url: good.value.url, id: 4 }] })
    const eventId = sent.event_ids[0]

    // Honest state: the server did not deliver, says how the recipient reads it, and raises no failure.
    let ref
    for (let i = 0; i < 100 && (ref = await refOf(eventId, WORKER, 0))?.state === 'pending'; i++) await sleep(50)
    assert.equal(ref?.state, 'skipped', JSON.stringify(ref))
    assert.match(ref.reason, new RegExp(`read it with the attachment tool \\(event_id ${eventId}, attachment_id 0\\)`))
    const notices = await d.seed(async store => (await store.getInboxDeliveriesLimited(WORKER, 100)).filter(row => row.from === 'tlda-materializer'))
    assert.deepEqual(notices, [])

    // The authorized consumer reads exact bytes, directly and through the Claude bridge.
    const read = await call(d.env.CLOUD_WORKER_TOKEN, 'attachment', { event_id: eventId, attachment_id: 0 })
    assert.equal(read.status, 200, JSON.stringify(read.body))
    assert.equal(read.body.error, undefined, JSON.stringify(read.body.error))
    const blob = Buffer.from(read.body.result.content.find(block => block.type === 'resource').resource.blob, 'base64')
    assert.ok(blob.equals(dummy))
    assert.equal(sha256(blob), good.attachment.sha256)
    assert.deepEqual({ ...read.body.result.structuredContent }, { event_id: eventId, attachment_id: 0, name: 'dummy-attachment.bin', mimeType: 'application/octet-stream', size: 4096, sha256: good.attachment.sha256 })
    // A relative /api/file URL, as /api/upload returns it, names this server.
    assert.match(good.value.url, /^\/api\/file\?/)
    const relative = await call(d.env.CLOUD_WORKER_TOKEN, 'attachment', { event_id: eventId, attachment_id: 4 })
    assert.equal(relative.body.error, undefined, JSON.stringify(relative.body.error))
    assert.ok(Buffer.from(relative.body.result.content.find(block => block.type === 'resource').resource.blob, 'base64').equals(dummy))
    const bridge = createHostedBridge({ server: d.base, thread: SESSION, token: d.env.CLOUD_WORKER_TOKEN })
    await bridge.handle({ method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const bridged = await bridge.handle({ method: 'tools/call', params: { name: 'attachment', arguments: { event_id: eventId, attachment_id: 0 } } })
    assert.ok(Buffer.from(bridged.content.find(block => block.type === 'resource').resource.blob, 'base64').equals(dummy))

    // Fail closed: reasons, no bytes, no URL.
    for (const [id, reason] of [[1, /expired-attachment\.bin on message \d+ not delivered: the upload is no longer on the server/],
      [2, /stale-attachment\.bin on message \d+ not delivered: the bytes on the server no longer match the sender's sha256/],
      [3, /foreign-attachment\.bin on message \d+ not delivered: it is not an upload on this server/],
      [9, /has no file attachment 9/]]) {
      const refused = await call(d.env.CLOUD_WORKER_TOKEN, 'attachment', { event_id: eventId, attachment_id: id })
      assert.match(refused.body.error?.message || '', reason, JSON.stringify(refused.body))
      assert.equal(refused.body.result, undefined)
      assert.doesNotMatch(JSON.stringify(refused.body), /api\/file|127\.0\.0\.2/)
    }
    // A fleetRead binding can read this event through thread, so it gets the file, verified, though its inbox does not show it.
    assert.equal(await d.seed(store => store.inboxShowsEvent(eventId, HISTORIAN)), false)
    const shownByThread = await call(d.env.HISTORIAN_TOKEN, 'thread', { message_id: eventId })
    assert.equal(shownByThread.body.error, undefined, JSON.stringify(shownByThread.body))
    const historian = await call(d.env.HISTORIAN_TOKEN, 'attachment', { event_id: eventId, attachment_id: 0 })
    assert.equal(historian.body.error, undefined, JSON.stringify(historian.body.error))
    assert.ok(Buffer.from(historian.body.result.content.find(block => block.type === 'resource').resource.blob, 'base64').equals(dummy))
    const historianStale = await call(d.env.HISTORIAN_TOKEN, 'attachment', { event_id: eventId, attachment_id: 2 })
    assert.match(historianStale.body.error?.message || '', /no longer match the sender's sha256/, 'safety checks still apply')
    // A valid binding without fleetRead whose inbox does not show the message is refused, though it names the event and attachment exactly.
    const outsider = await call(d.env.OUTSIDER_TOKEN, 'attachment', { event_id: eventId, attachment_id: 0 })
    assert.match(outsider.body.error?.message || '', /requires a message this binding can read/)
    assert.equal(outsider.body.result, undefined)
    const anonymous = await call(randomBytes(32).toString('hex'), 'attachment', { event_id: eventId, attachment_id: 0 })
    assert.equal(anonymous.status, 401)
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + d.log(); throw error
  } finally { await d.cleanup() }
})

test('the SessionStart hook\'s join check is the server\'s cloud-identity answer, and changes nothing', { timeout: 120000 }, async () => {
  const d = await deployment()
  const { cloudSessionFleetId } = await import('../../shared/cloud-session-identity.mjs')
  const SESSION_ID = 'session_joincheck'
  // The real check, as tailnet-hook.sh runs it.
  const check = machine => execFileSync(process.execPath, [join(repo, 'scripts/claude-cloud-worker/join.mjs'), '--check'], { cwd: repo, encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: join(d.state, 'home'), CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: SESSION_ID, TLDA_FLEET_SERVER: d.base, TLDA_CLOUD_MACHINE: machine } })
  try {
    d.configure(undefined, { tokenGating: false, cloudMachines: { 'claude-cloud': { provider: 'claude', accountContext: d.account } } })
    await d.start()
    assert.equal(check('claude-cloud'), `tlda join: ${d.base} accepts cloud machine claude-cloud; this session will join as ${cloudSessionFleetId(SESSION_ID)}\n`)
    assert.match(check('not-configured'), new RegExp(`^tlda join: cannot join ${d.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} as cloud machine not-configured: .*"not-configured" is not a configured cloud machine \\(server\\.yaml cloudMachines: claude-cloud\\)`))
    const row = await d.seed(store => store.getAgent(cloudSessionFleetId(SESSION_ID)))
    assert.equal(row, null, 'checking joined nobody')
  } finally {
    await d.cleanup()
  }
})

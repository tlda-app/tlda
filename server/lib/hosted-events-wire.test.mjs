// Real unified-server routing and inbox proof. Callback acceptance is exercised
// separately against a local receiver; this test requires production SSRF
// checks to reject its deliberately non-public destination. No hosted turn runs.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { createHostedEvents, HOSTED_EVENT_NAME, MCP_VERSION } from './hosted-events.mjs'
import { createCloudFleetClient } from '../../scripts/cloud-fleet.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

test('real chat dispatch preserves immediate, hold, urgent, batch, observer, and unread semantics for a hosted route', { timeout: 45000 }, async () => {
  assert.equal(resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8' }).trim()), resolve(repo), 'Launch the server from this test source tree')
  assert.equal(existsSync(join(repo, '.env')), false, 'Use a clean checkout without repository .env')
  const state = mkdtempSync(join(tmpdir(), 'tlda-hosted-wire-'))
  const configDir = join(state, 'config'); mkdirSync(configDir)
  const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const port = probe.address().port; await new Promise(done => probe.close(done))
  const base = `http://127.0.0.1:${port}`
  const operator = randomBytes(32).toString('hex')
  // TLDA_TLS_CERT/KEY: plain HTTP whatever certificate HOME holds (as dd473cdcf); the paths never exist.
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'hosted-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: operator, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem') })
  const names = ['immediate', 'hold', 'batch', 'observer']
  const hostedConfig = { namespace: 'wire-test', callbackOrigins: ['https://localhost'], bindings: names.map((name, index) => {
    const tokenEnv = `HOSTED_TEST_${index}`; env[tokenEnv] = randomBytes(32).toString('hex')
    return { recipientId: `fleet:hosted-${name}`, hostedThreadId: `existing-test-thread-${name}`, tokenEnv,
      ...(name === 'immediate' ? { fleetChat: { mode: 'scoped', to: 'fleet:test-sender' }, fleetRead: true } : {}) }
  }) }
  writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), hostedEvents: hostedConfig }))
  writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: hosted-test\n  values:\n    hosted-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
  // Seed a disposable database using the real store and subscription lifecycle.
  // The only stub here echoes verification before the actual server starts.
  const oldConfig = process.env.TLDA_CONFIG_DIR; process.env.TLDA_CONFIG_DIR = configDir
  const { FleetStore } = await import('./fleet-store.mjs')
  const store = new FleetStore(env.TLDA_FLEET_DB, { taskDoc: false })
  for (const name of names) {
    await store.upsertAgent({ id: `fleet:hosted-${name}`, friendly_name: `hosted-${name}`, human: false, dead: false })
    await store.ensureSubscription({ owner: `fleet:hosted-${name}`, query: name === 'observer' ? 'to:hosted-immediate' : 'to:me', notificationPolicy: name === 'hold' ? 'hold' : name === 'batch' ? 'batch(1s)' : 'immediate' })
  }
  await store.upsertAgent({ id: 'fleet:test-sender', friendly_name: 'test-sender', human: true })
  const seed = createHostedEvents(hostedConfig, { fleetStore: store, environment: env, post: async (_url, request) => ({ status: 200, body: JSON.stringify({ challenge: JSON.parse(request.body).challenge }) }) })
  for (const bindingConfig of hostedConfig.bindings) {
    const binding = await seed.authenticate('Bearer ' + env[bindingConfig.tokenEnv])
    await seed.subscribe(binding, { name: HOSTED_EVENT_NAME, arguments: { recipient_id: bindingConfig.recipientId }, delivery: { mode: 'webhook', url: 'https://localhost/events', secret: 'whsec_' + randomBytes(32).toString('base64') } })
  }
  store.close()
  if (oldConfig === undefined) delete process.env.TLDA_CONFIG_DIR; else process.env.TLDA_CONFIG_DIR = oldConfig
  let pid, wire
  try {
    const start = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},reclaimPort:false}));`
    pid = Number(execFileSync(process.execPath, ['--input-type=module', '-e', start], { cwd: repo, env, encoding: 'utf8', timeout: 10000 }).trim())
    async function get(route) { const r = await fetch(base + route, { headers: { authorization: 'Bearer ' + operator }, signal: AbortSignal.timeout(5000) }); assert.equal(r.status, 200); return await r.json() }
    let healthy = false
    for (let i = 0; i < 150; i++) { try { const h = await get('/api/health'); assert.deepEqual(h.machines, []); healthy = true; break } catch {} await sleep(100) }
    assert.ok(healthy, readFileSync(join(state, 'server.log'), 'utf8'))
    const hostedHeaders = { authorization: 'Bearer ' + env.HOSTED_TEST_0, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'hosted_binding' }
    const hostedBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hosted_binding', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'wire-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } })
    const mapped = await fetch(base + '/mcp/hosted', { method: 'POST', headers: hostedHeaders, body: hostedBody })
    assert.equal(mapped.status, 200)
    assert.deepEqual((await mapped.json()).result.structuredContent, { recipient_id: 'fleet:hosted-immediate', hosted_thread_id: 'existing-test-thread-immediate' })
    assert.equal((await fetch(base + '/mcp/hosted', { method: 'POST', headers: { ...hostedHeaders, authorization: 'Bearer ' + operator }, body: hostedBody })).status, 401)
    const malformed = await fetch(base + '/mcp/hosted', { method: 'POST', headers: hostedHeaders, body: '{' })
    assert.equal(malformed.status, 400); assert.equal((await malformed.json()).error.code, -32700)
    const pending = new Map()
    let resolveOpen, rejectOpen
    const opened = new Promise((done, reject) => { resolveOpen = done; rejectOpen = reject })
    wire = new ResilientWS({
      url: () => base.replace('http:', 'ws:') + '/ws/fleet',
      label: 'hosted-wire-test',
      connectAttemptTimeoutMs: 5000,
      onOpen: () => resolveOpen(),
      onMessage: message => {
        const request = pending.get(message.id)
        if (!request) return
        if (message.error) request.reject(new Error(JSON.stringify(message.error)))
        else request.resolve(message.result)
      },
      onClose: reason => {
        rejectOpen(new Error(`Fleet wire closed: ${reason}`))
        rejectWsRequests(pending, request => new Error(`Fleet wire closed during ${request.type}: ${reason}`))
      },
    })
    wire.connect()
    await opened
    let serial = 0
    function rpc(type, payload) {
      const id = `hosted-wire-${++serial}`
      return startWsRequest({ pending, id, type, deadlineMs: 10000, send: () => wire.send({ id, type, ...payload }) })
    }
    const send = (name, priority = 'normal') => rpc('chat', { from: 'fleet:test-sender', to: `fleet:hosted-${name}`, message: `local ${name} ${priority} probe`, metadata: { priority }, _tempId: `hosted-${name}-${priority}` })
    const traces = async result => (await get('/api/diagnostics/control-plane-traces?trace_id=' + encodeURIComponent(result.trace_id))).trace.events
    const immediate = await send('immediate')
    assert.equal(immediate.receipts[0].delivery, 'queued'); assert.equal(immediate.receipts[0].wokeRecipient, 'no')
    let observed = []
    for (let i = 0; i < 100; i++) { observed = await traces(immediate); if (observed.some(row => row.operation === 'hosted-event.notify')) break; await sleep(50) }
    assert.equal(observed.filter(row => row.operation === 'hosted-event.notify').length, 1, 'observer must not receive a hosted notification')
    assert.equal(observed.find(row => row.operation === 'hosted-event.notify').status, 'not-accepted', 'production transport must reject localhost')
    assert.equal(observed.some(row => row.operation === 'notification.symptom'), false, 'hosted route must not report a missing daemon')
    const held = await send('hold')
    await sleep(100)
    assert.equal((await traces(held)).some(row => row.operation === 'hosted-event.notify'), false)
    const urgent = await send('hold', 'urgent')
    const batched = await send('batch')
    assert.equal(batched.receipts[0].delivery, 'batched')
    assert.equal((await traces(batched)).some(row => row.operation === 'hosted-event.notify'), false)
    for (const result of [urgent, batched]) {
      let events = []
      for (let i = 0; i < 120; i++) { events = await traces(result); if (events.some(row => row.operation === 'hosted-event.notify')) break; await sleep(50) }
      assert.ok(events.some(row => row.operation === 'hosted-event.notify'), `Selected notification never reached the hosted adapter: ${JSON.stringify({ receipts: result.receipts, events })}`)
    }
    const inbox = await rpc('my-task', { agent: 'fleet:hosted-immediate' })
    assert.ok(inbox.messages.some(row => row.id === immediate.event_ids[0]))
    assert.equal((await rpc('unread-count', { agent: 'fleet:hosted-immediate' })).count, 1)
    await rpc('ack-inbox', { agent: 'fleet:hosted-immediate', event_ids: immediate.event_ids })
    assert.equal((await rpc('unread-count', { agent: 'fleet:hosted-immediate' })).count, 0)
    // Actual cloud client → hosted HTTP → normal chat → canonical sender inbox.
    // A finished/read input can still receive a later work result.
    const worker = createCloudFleetClient({ server: base, recipient: 'fleet:hosted-immediate', thread: 'existing-test-thread-immediate', token: env.HOSTED_TEST_0 })
    const cliBinding = JSON.parse(execFileSync(process.execPath, [join(repo, 'scripts/cloud-fleet.mjs'), 'binding', '--server', base], {
      env: { ...env, TLDA_HOSTED_RECIPIENT: 'fleet:hosted-immediate', TLDA_HOSTED_THREAD_ID: 'existing-test-thread-immediate', TLDA_HOSTED_TOKEN: env.HOSTED_TEST_0 }, encoding: 'utf8', timeout: 10000,
    }))
    const { content: bindingContent, ...bindingFields } = cliBinding
    assert.deepEqual(bindingFields, { recipient_id: 'fleet:hosted-immediate', hosted_thread_id: 'existing-test-thread-immediate' })
    assert.deepEqual(bindingContent, [{ type: 'text', text: JSON.stringify(bindingFields) }])
    const check = await worker.check()
    assert.equal(check.hosted_endpoint.exposed, true)
    const task = await rpc('chat', { from: 'fleet:test-sender', to: 'fleet:hosted-immediate', message: 'Compute 6 times 7 and return the answer.', _tempId: 'cloud-work-input' })
    const fetched = await worker.call('inbox')
    assert.ok(fetched.messages.some(row => row.id === task.event_ids[0]))
    await worker.call('ack_inbox', { fetched_receipt: fetched.fetched_receipt, event_ids: task.event_ids })
    const replyArgs = { event_id: task.event_ids[0], message: `Computed result: ${6 * 7}`, request_id: 'cloud-work-result' }
    const [result, concurrent] = await Promise.all([worker.call('reply', replyArgs), worker.call('reply', replyArgs)])
    assert.equal(result.ok, true); assert.equal(result.event_ids.length, 1)
    assert.deepEqual(concurrent.event_ids, result.event_ids, 'concurrent identical replies must share the canonical insertion')
    const retry = await worker.call('reply', replyArgs)
    assert.deepEqual(retry.event_ids, result.event_ids, 'identical retry must reuse the canonical chat event')
    const senderInbox = await rpc('my-task', { agent: 'fleet:test-sender' })
    const replies = senderInbox.messages.filter(row => row.id === result.event_ids[0])
    assert.equal(replies.length, 1); assert.equal(replies[0].from, 'fleet:hosted-immediate')
    assert.equal(replies[0].text, 'Computed result: 42')
    assert.equal((await rpc('unread-count', { agent: 'fleet:hosted-immediate' })).count, 0)
    const migrated = await worker.call('chat', { to: 'fleet:test-sender', message: replyArgs.message, request_id: replyArgs.request_id, reply_to: task.event_ids[0], max_recipients: 1 })
    assert.deepEqual(migrated.event_ids, result.event_ids, 'cross-name retry must not duplicate an old reply')
    const directArgs = { to: 'test-sender', message: 'new topic without prerequisite input', request_id: 'direct-topic' }
    const [direct, duplicate] = await Promise.all([worker.call('chat', directArgs), worker.call('chat', directArgs)])
    assert.deepEqual(duplicate.event_ids, direct.event_ids)
    await assert.rejects(worker.call('chat', { ...directArgs, message: 'conflicting retry' }), /HTTP 400/)
    await assert.rejects(worker.call('chat', { to: 'fleet:test-sender', message: 'conflicting old reply retry', reply_to: task.event_ids[0], request_id: replyArgs.request_id, max_recipients: 1 }), /HTTP 400/)
    const directRecord = (await rpc('my-task', { agent: 'fleet:test-sender' })).messages.find(row => row.id === direct.event_ids[0])
    assert.equal(directRecord.from, 'fleet:hosted-immediate'); assert.equal(directRecord.text, directArgs.message)
    await assert.rejects(worker.call('chat', { to: 'hosted-hold', message: 'outside scope' }), /HTTP 400/)
    const discovered = await worker.call('roster', { filter: 'TEST-SENDER', limit: 1 })
    assert.deepEqual(discovered.agents.map(row => row.id), ['fleet:test-sender']); assert.equal(discovered.totals.total, 1)
    assert.equal((await worker.call('roster', { filter: 'hosted-hold' })).agents.length, 0)
    const cliEnvironment = { ...env, TLDA_HOSTED_RECIPIENT: 'fleet:hosted-immediate', TLDA_HOSTED_THREAD_ID: 'existing-test-thread-immediate', TLDA_HOSTED_TOKEN: env.HOSTED_TEST_0 }
    const cli = (action, args) => JSON.parse(execFileSync(process.execPath, [join(repo, 'scripts/cloud-fleet.mjs'), action, '--server', base], {
      env: cliEnvironment, input: JSON.stringify(args), encoding: 'utf8', timeout: 10000,
    }))
    assert.deepEqual(cli('chat', directArgs).event_ids, direct.event_ids, 'real finite CLI replays the same canonical send')
    assert.deepEqual(cli('roster', { filter: 'TEST-SENDER', limit: 1 }).agents.map(row => row.id), ['fleet:test-sender'])
    const amend = { amend_id: direct.event_ids[0], message: 'corrected topic', request_id: 'amend-direct-topic' }
    const [amended, sameAmend] = await Promise.all([worker.call('chat', amend), worker.call('chat', amend)])
    assert.ok(Number.isSafeInteger(amended.amend_id))
    assert.equal(sameAmend.amend_id, amended.amend_id)
    await assert.rejects(worker.call('chat', { ...amend, message: 'conflicting amend retry' }), /HTTP 400/)
    await assert.rejects(worker.call('chat', { amend_id: task.event_ids[0], message: 'cannot amend someone else' }), /HTTP 400/)
    const overlap = (text, hash) => rpc('chat', { from: 'fleet:test-sender', to: 'fleet:hosted-immediate', message: text,
      operation_id: 'local-overlap', _tempId: 'local-overlap', metadata: { client_request_key: 'local-overlap', client_request_hash: hash } })
    const overlapping = await Promise.allSettled([overlap('first authored input', 'first'), overlap('conflicting authored input', 'second')])
    assert.equal(overlapping.filter(row => row.status === 'fulfilled').length, 1, 'overlapping conflicting request must refuse one send')
    assert.equal(overlapping.filter(row => row.status === 'rejected').length, 1)
    const same = (hash = 'same') => rpc('chat', { from: 'fleet:test-sender', to: 'fleet:hosted-immediate', message: 'identical overlap',
      operation_id: 'identical-local-overlap', _tempId: 'identical-local-overlap', metadata: { client_request_key: 'identical-local-overlap', client_request_hash: hash } })
    const identical = await Promise.all([same(), same()])
    assert.deepEqual(identical[0].event_ids, identical[1].event_ids)
    const delegated = await rpc('delegate', { agent: 'fleet:hosted-immediate', from: 'fleet:test-sender', description: 'isolated delegated input', message: 'return a delegated result' })
    const delegateInput = delegated.delegate_event_id || delegated.event_id
    assert.ok(Number.isSafeInteger(delegateInput))
    const delegateReply = { event_id: delegateInput, message: 'delegated result', request_id: 'delegate-result' }
    const oldDelegate = await worker.call('reply', delegateReply)
    const newDelegate = await worker.call('chat', { to: 'fleet:test-sender', reply_to: delegateInput, message: delegateReply.message, request_id: delegateReply.request_id, max_recipients: 1 })
    assert.deepEqual(newDelegate.event_ids, oldDelegate.event_ids, 'actual delegate-backed migration must reuse the canonical reply')
    const freshDelegate = await worker.call('chat', { to: 'fleet:test-sender', reply_to: delegateInput, message: 'fresh delegated result', request_id: 'fresh-delegate-result' })
    assert.equal((await get('/api/events/chat/' + freshDelegate.event_ids[0])).event.metadata.reply_to, delegateInput)
    const contextArgs = { from: 'fleet:test-sender', to: 'fleet:hosted-immediate', message: 'stable authored context', operation_id: 'canonical-context-retry', _tempId: 'canonical-context-retry' }
    const contextResult = await rpc('chat', { ...contextArgs, preambleRef: { doc: 'test', version: 'v1' }, metadata: { client_request_key: 'canonical-context-retry', client_request_hash: 'authored-context-hash' } })
    const contextRetry = await rpc('chat', { ...contextArgs, preambleRef: { doc: 'test', version: 'v2' }, metadata: { client_request_key: 'canonical-context-retry', client_request_hash: 'authored-context-hash' } })
    assert.deepEqual(contextRetry.event_ids, contextResult.event_ids)
    assert.equal((await get('/api/events/chat/' + contextResult.event_ids[0])).event.metadata.preambleRef.version, 'v1')
  } catch (error) {
    error.message += '\nDisposable unified-server log:\n' + readFileSync(join(state, 'server.log'), 'utf8')
    throw error
  } finally {
    wire?.close()
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
      let alive = true
      for (let i = 0; i < 100; i++) {
        try {
          // ps works on both the Mac test host and Linux. A missing /proc
          // directory on Mac must never count as proof that a server stopped.
          const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()
          alive = !!state && !state.startsWith('Z')
        } catch (error) {
          if (error.status !== 1) throw error
          alive = false // ps reports no matching process with status 1.
        }
        if (!alive) break
        await sleep(100)
      }
      assert.equal(alive, false, `Owned server ${pid} did not stop; state retained at ${state}`)
    }
    rmSync(state, { recursive: true, force: true })
  }
})

test('real server distinguishes default fallback, unbound exposure and authenticated discovery with no callback approval', { timeout: 45000 }, async () => {
  assert.equal(resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8' }).trim()), resolve(repo))
  assert.equal(existsSync(join(repo, '.env')), false)
  for (const mode of ['default', 'exposed', 'discovery']) {
    const exposed = mode !== 'default', bound = mode === 'discovery'
    const state = mkdtempSync(join(tmpdir(), 'tlda-hosted-exposure-'))
    const configDir = join(state, 'config'); mkdirSync(configDir)
    const probe = createServer(); await new Promise(done => probe.listen(0, '127.0.0.1', done))
    const port = probe.address().port; await new Promise(done => probe.close(done))
    const base = `http://127.0.0.1:${port}`
    const operator = randomBytes(32).toString('hex')
    const scoped = randomBytes(32).toString('hex')
    const recipient = 'fleet:bootstrap-test'
    const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
    Object.assign(env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'hosted-exposure-test', PROJECTS_DIR: join(state, 'projects'), TLDA_FLEET_DB: join(state, 'fleet.db'), TLDA_CLASSROOM_DB: join(state, 'classroom.db'), TLDA_TOKEN_RW: operator, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', TLDA_TLS_CERT: join(state, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(state, 'no-tls', 'key.pem') })
    if (bound) env.HOSTED_BOOTSTRAP_TOKEN = scoped
    const hostedEvents = { namespace: 'bootstrap-test', callbackOrigins: [], bindings: [{ recipientId: recipient, hostedThreadId: 'existing-bootstrap-thread', tokenEnv: 'HOSTED_BOOTSTRAP_TOKEN' }] }
    writeFileSync(join(configDir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, uploadDir: join(state, 'uploads'), ...(bound ? { hostedEvents } : exposed ? { exposeHostedEndpoint: true } : {}) }))
    writeFileSync(join(configDir, 'daemon.yaml'), `environments:\n  default: hosted-exposure-test\n  values:\n    hosted-exposure-test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n      runtimeRoot: ${JSON.stringify(resolve(repo))}\nterminalInputAllowed: false\n`)
    if (bound) {
      const oldConfig = process.env.TLDA_CONFIG_DIR; process.env.TLDA_CONFIG_DIR = configDir
      try {
        const { FleetStore } = await import('./fleet-store.mjs')
        const store = new FleetStore(env.TLDA_FLEET_DB, { taskDoc: false })
        try { await store.upsertAgent({ id: recipient, friendly_name: 'bootstrap-test', human: false, dead: false }) } finally { store.close() }
      } finally {
        if (oldConfig === undefined) delete process.env.TLDA_CONFIG_DIR; else process.env.TLDA_CONFIG_DIR = oldConfig
      }
    }
    let pid
    try {
      const start = `import {spawnDetachedServer} from ${JSON.stringify(join(repo, 'cli/lib/server-start.mjs'))}; console.log(spawnDetachedServer({serverScript:${JSON.stringify(join(repo, 'server/unified-server.mjs'))},port:${port},logFile:${JSON.stringify(join(state, 'server.log'))},reclaimPort:false}));`
      pid = Number(execFileSync(process.execPath, ['--input-type=module', '-e', start], { cwd: repo, env, encoding: 'utf8', timeout: 10000 }).trim())
      let healthy = false, healthFailure = 'no health response observed'
      for (let i = 0; i < 150; i++) {
        try {
          const r = await fetch(base + '/api/health', { headers: { authorization: 'Bearer ' + operator }, signal: AbortSignal.timeout(5000) })
          if (r.ok) { healthy = true; break }
          healthFailure = `HTTP ${r.status}`
        } catch (error) { healthFailure = error.cause?.code || error.message }
        await sleep(100)
      }
      assert.ok(healthy, `Health probe ${base}/api/health did not become ready: ${healthFailure}\n${readFileSync(join(state, 'server.log'), 'utf8')}`)
      const url = base + '/mcp/hosted'
      const get = await fetch(url)
      // A clean source worktree has no generated client HTML, so its ordinary
      // fallback is 404 HTML. A built tree serves 200 HTML. Neither is hosted MCP.
      if (exposed) assert.equal(get.status, 405)
      else assert.ok([200, 404].includes(get.status))
      if (exposed) assert.equal(get.headers.get('allow'), 'POST')
      else assert.match(get.headers.get('content-type'), /text\/html/)
      for (const method of ['server/discover', 'events/list', 'tools/list', 'tools/call']) {
        const response = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': 'hosted_binding' } : {}), authorization: 'Bearer ' + (bound ? scoped : operator) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...(method === 'tools/call' ? { name: 'hosted_binding', arguments: {} } : {}), _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'exposure-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
        })
        assert.equal(response.status, bound ? 200 : exposed ? 503 : 404)
        if (!exposed) { assert.match(response.headers.get('content-type'), /text\/html/); continue }
        const body = await response.json()
        assert.equal(body.jsonrpc, '2.0'); assert.equal(body.id, 7)
        if (bound) {
          if (method === 'server/discover') assert.deepEqual(body.result.supportedVersions, [MCP_VERSION])
          if (method === 'events/list') assert.deepEqual(body.result.events[0].inputSchema.properties.recipient_id.enum, [recipient])
          if (method === 'tools/list') assert.ok(body.result.tools.some(tool => tool.name === 'hosted_binding'))
          if (method === 'tools/call') assert.deepEqual(body.result.structuredContent, { recipient_id: recipient, hosted_thread_id: 'existing-bootstrap-thread' })
          continue
        }
        assert.equal(body.error.code, -32603)
        assert.match(body.error.message, /no hostedEvents binding is configured/)
        assert.ok(body.error.data.missing.includes('hostedEvents.bindings[].hostedThreadId'))
        assert.equal(JSON.stringify(body).includes(operator), false)
      }
      if (bound) {
        const secret = 'whsec_' + randomBytes(32).toString('base64')
        const body = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'events/subscribe', params: { name: HOSTED_EVENT_NAME, arguments: { recipient_id: recipient }, delivery: { mode: 'webhook', url: 'https://callback.example/private-path?token=private-token', secret }, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'bootstrap-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } })
        for (const credential of ['', operator, scoped]) {
          const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'events/subscribe', authorization: 'Bearer ' + credential }, body })
          assert.equal(response.status, credential === scoped ? 400 : 401)
          if (credential === scoped) assert.deepEqual((await response.json()).error.data, { callback_origin: 'https://callback.example', required_configuration: 'hostedEvents.callbackOrigins' })
        }
        const log = readFileSync(join(state, 'server.log'), 'utf8')
        assert.match(log, /callback origin not authorized: https:\/\/callback\.example/)
        for (const privateValue of [scoped, secret, 'private-path', 'private-token']) assert.equal(log.includes(privateValue), false)
      }
      if (exposed) {
        const browser = await fetch(url, { method: 'POST', headers: { origin: 'https://hostile.example', 'content-type': 'application/json' }, body: '{}' })
        assert.equal(browser.status, 403)
      }
    } catch (error) {
      error.message += '\nDisposable unified-server log:\n' + readFileSync(join(state, 'server.log'), 'utf8')
      throw error
    } finally {
      if (pid) {
        try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
        let alive = true
        for (let i = 0; i < 100; i++) {
          try { const status = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); alive = !!status && !status.startsWith('Z') } catch (error) { if (error.status !== 1) throw error; alive = false }
          if (!alive) break
          await sleep(100)
        }
        assert.equal(alive, false, `Owned exposure server ${pid} did not stop; state retained at ${state}`)
      }
      rmSync(state, { recursive: true, force: true })
    }
  }
})

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildTurnText,
  handleNotice,
  isDuplicate,
  loadSeenEventIds,
  mspTurnStart,
  parseArgs,
  recordEvent,
  resolveConfig,
  resolveMspStateDir,
  startListener,
  validateNotice,
  validateServerOrigin,
} from './listener.mjs'

const makeTempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-cloud-listener-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Start a real Unix domain socket MSP stand-in server in a short /tmp path
// (macOS sun_path is 104 bytes).
async function startMockMspBridge(t, handler) {
  const sockDir = mkdtempSync(join('/tmp', 'msp-'))
  const sockPath = join(sockDir, 'bridge.sock')
  const requests = []
  const server = createServer(conn => {
    let buf = ''
    conn.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const req = JSON.parse(line)
        requests.push(req)
        const reply = handler(req, requests.length)
        if (reply) conn.write(JSON.stringify(reply) + '\n')
      }
    })
  })
  await new Promise(resolve => server.listen(sockPath, resolve))
  t.after(() => {
    server.close()
    rmSync(sockDir, { recursive: true, force: true })
  })
  return { sockDir, sockPath, requests }
}

test('parseArgs parses CLI flags cleanly', () => {
  assert.deepEqual(
    parseArgs(['--serve', '--msp-timeout-ms', '5000']),
    {
      dryRun: false,
      stdin: false,
      serve: true,
      help: false,
      stateDir: null,
      bridgeSock: null,
      mspTimeoutMs: 5000,
    }
  )
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument: --bogus/)
})

test('validateServerOrigin enforces http/https and optional TLDA_ALLOWED_SERVER_HOSTS', () => {
  assert.equal(validateServerOrigin('https://tlda.example.ts.net/foo'), 'https://tlda.example.ts.net')
  assert.throws(() => validateServerOrigin('ftp://tlda.example.ts.net'), /Unsupported protocol/)
  assert.equal(
    validateServerOrigin('https://tlda.example.ts.net', { TLDA_ALLOWED_SERVER_HOSTS: 'tlda.example.ts.net,other.example.ts.net' }),
    'https://tlda.example.ts.net'
  )
  assert.throws(
    () => validateServerOrigin('https://untrusted.example.com', { TLDA_ALLOWED_SERVER_HOSTS: 'tlda.example.ts.net' }),
    /not in TLDA_ALLOWED_SERVER_HOSTS/
  )
})

test('validateNotice accepts direct v1 notices and broker v2 payloads, and rejects mismatches', () => {
  const v1 = validateNotice({
    agent_id: 'fleet:1234abcd',
    event_ids: [101, 102],
    trace_id: 'trace-1',
  }, 'fleet:1234abcd')
  assert.equal(v1.ok, true)
  assert.deepEqual(v1.notice, {
    agent_id: 'fleet:1234abcd',
    event_ids: [101, 102],
    text: null,
    priority: 'normal',
    trace_id: 'trace-1',
  })
  assert.equal(buildTurnText(v1.notice), '📬 fleet:1234abcd · #101. Check inbox().')

  const v2 = validateNotice({
    v: 2,
    recipient: 'fleet:1234abcd',
    text: '📬 worker ← lead · #205. Check inbox().',
    priority: 'urgent',
    unread: 1,
    event_ids: [205],
    trace_id: 'trace-2',
  }, 'fleet:1234abcd')
  assert.equal(v2.ok, true)
  assert.deepEqual(v2.notice.event_ids, [205])
  assert.equal(v2.notice.priority, 'urgent')
  assert.equal(buildTurnText(v2.notice), '📬 worker ← lead · #205. Check inbox().')

  // Broker v2 payload where event_ids is extracted from #<id> in text
  const v2FromText = validateNotice({
    v: 2,
    recipient: 'fleet:1234abcd',
    text: '📬 worker ← lead · #309. Check inbox().',
    priority: 'normal',
    unread: 1,
  }, 'fleet:1234abcd')
  assert.equal(v2FromText.ok, true)
  assert.deepEqual(v2FromText.notice.event_ids, [309])

  const mismatch = validateNotice({
    agent_id: 'fleet:other',
    event_ids: [101],
  }, 'fleet:1234abcd')
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /agent_id mismatch/)

  const emptyIds = validateNotice({
    agent_id: 'fleet:1234abcd',
    event_ids: [],
  }, 'fleet:1234abcd')
  assert.equal(emptyIds.ok, false)
  assert.match(emptyIds.error, /event_id/)
})

test('loadSeenEventIds ignores failed dispatches so redelivered notices are retried', t => {
  const dir = makeTempDir(t)
  const stateFile = join(dir, 'seen-events.jsonl')

  recordEvent(stateFile, { agent_id: 'fleet:1234abcd', event_ids: [500], trace_id: 't1' }, 'broker-ordinary', {
    dispatch: { ok: false, mode: 'connect-error', reason: 'ECONNREFUSED' },
  })
  assert.equal(isDuplicate(loadSeenEventIds(stateFile), [500]), false, 'failed dispatch must not mark event 500 as seen')

  recordEvent(stateFile, { agent_id: 'fleet:1234abcd', event_ids: [500], trace_id: 't1' }, 'broker-ordinary', {
    dispatch: { ok: true, mode: 'msp-turn-started', session_id: 'sess-1' },
  })
  assert.equal(isDuplicate(loadSeenEventIds(stateFile), [500]), true, 'successful dispatch marks event 500 as seen')
})

test('handleNotice dispatches multi-turn continuation across sequential notices and deduplicates repeats', async t => {
  const dir = makeTempDir(t)
  const sessionId = '019a0000-0000-7000-8000-000000000077'
  const { sockPath, requests } = await startMockMspBridge(t, (req, count) => ({
    jsonrpc: '2.0',
    id: req.id,
    result: { turn_id: `turn-${count}`, session_id: req.params.session_id },
  }))

  const config = resolveConfig({
    HOME: dir,
    TLDA_CONFIG_DIR: dir,
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
    MUSE_CLOUD_SESSION_ID: sessionId,
    FLEET_ID: 'fleet:778899aa',
  })

  // Turn 1: initial message #101
  const first = await handleNotice({
    v: 2,
    recipient: 'fleet:778899aa',
    text: '📬 worker ← lead · #101. Check inbox().',
    event_ids: [101],
    trace_id: 'trace-101',
  }, config, { source: 'broker-ordinary', bridgeSock: sockPath })

  assert.equal(first.ok, true)
  assert.equal(first.duplicate, false)
  assert.equal(first.dispatch.ok, true)
  assert.equal(first.dispatch.mode, 'msp-turn-started')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'session/turn/start')
  assert.equal(requests[0].params.session_id, sessionId)
  assert.deepEqual(requests[0].params.prompt, [{ type: 'text', text: '📬 worker ← lead · #101. Check inbox().' }])

  // Duplicate delivery of #101 is skipped without touching MSP
  const dup = await handleNotice({
    v: 2,
    recipient: 'fleet:778899aa',
    text: '📬 worker ← lead · #101. Check inbox().',
    event_ids: [101],
    trace_id: 'trace-101',
  }, config, { source: 'broker-ordinary', bridgeSock: sockPath })
  assert.equal(dup.ok, true)
  assert.equal(dup.duplicate, true)
  assert.equal(requests.length, 1)

  // Turn 2: second message #102 continues on the SAME session_id
  const second = await handleNotice({
    v: 2,
    recipient: 'fleet:778899aa',
    text: '📬 worker ← lead · #102. Check inbox().',
    event_ids: [102],
    trace_id: 'trace-102',
  }, config, { source: 'broker-ordinary', bridgeSock: sockPath })
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, false)
  assert.equal(second.dispatch.ok, true)
  assert.equal(second.dispatch.result.turn_id, 'turn-2')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].params.session_id, sessionId)
  assert.deepEqual(requests[1].params.prompt, [{ type: 'text', text: '📬 worker ← lead · #102. Check inbox().' }])

  // Verify seen-events.jsonl has exactly 2 non-corrupt records (no findIndex overwrite bug)
  const lines = readFileSync(config.stateFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.deepEqual(lines[0].event_ids, [101])
  assert.equal(lines[0].dispatch.result.turn_id, 'turn-1')
  assert.deepEqual(lines[1].event_ids, [102])
  assert.equal(lines[1].dispatch.result.turn_id, 'turn-2')
})

test('startListener wires createBrokerInbox, requests redelivery when MSP fails, and acknowledges once MSP starts the turn', async t => {
  const dir = makeTempDir(t)
  const sessionId = '019a0000-0000-7000-8000-000000000088'
  let shouldFailMsp = true
  const { sockDir, sockPath, requests } = await startMockMspBridge(t, (req, count) => {
    if (shouldFailMsp) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: 'session is busy with an active turn' },
      }
    }
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: { turn_id: `turn-${count}`, session_id: req.params.session_id },
    }
  })

  writeFileSync(join(sockDir, 'bridge.json'), JSON.stringify({ sessionId }))
  assert.equal(resolveMspStateDir({ MUSE_MSP_STATE_DIR: sockDir }, sessionId), sockDir)

  const config = resolveConfig({
    HOME: dir,
    TLDA_CONFIG_DIR: dir,
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
    MUSE_CLOUD_SESSION_ID: sessionId,
    FLEET_ID: 'fleet:8899aabb',
    TLDA_TOKEN_AGENT: 'test-agent-token',
  })

  let capturedInboxOpts = null
  let stopped = false
  const stderrLines = []
  const listener = await startListener(config, {
    bridgeSock: sockPath,
    stderr: { write: line => stderrLines.push(line) },
    createInbox: opts => {
      capturedInboxOpts = opts
      return {
        start: async () => {},
        stop: async () => { stopped = true },
      }
    },
  })

  assert.equal(listener.url, 'wss://tlda.example.ts.net/nats?token=test-agent-token')
  assert.equal(capturedInboxOpts.agentId, 'fleet:8899aabb')

  const payload = {
    v: 2,
    recipient: 'fleet:8899aabb',
    text: '📬 worker ← lead · #401. Check inbox().',
    priority: 'urgent',
    unread: 1,
    event_ids: [401],
    trace_id: 'trace-401',
  }

  // First delivery while MSP reports busy -> surface returns false so broker-inbox naks for redelivery
  const firstSurface = await capturedInboxOpts.surface(payload)
  assert.equal(firstSurface, false, 'busy MSP response must return false so broker redelivers')
  assert.equal(requests.length, 1)

  // Redelivery after turn finishes -> surface returns true so broker-inbox acks
  shouldFailMsp = false
  const secondSurface = await capturedInboxOpts.surface(payload)
  assert.equal(secondSurface, true, 'once MSP starts the turn, surface returns true to ack')
  assert.equal(requests.length, 2)

  // A third duplicate delivery is immediately acknowledged without a third MSP call
  const thirdSurface = await capturedInboxOpts.surface(payload)
  assert.equal(thirdSurface, true)
  assert.equal(requests.length, 2)

  await listener.stop()
  assert.equal(stopped, true)
})

test('startListener with real createBrokerInbox consumes JetStream messages, naks on MSP error, and acks on turn start', async t => {
  const dir = makeTempDir(t)
  const sessionId = '019a0000-0000-7000-8000-000000000099'
  let failFirstAttempt = true
  const { sockPath, requests } = await startMockMspBridge(t, (req, count) => {
    if (failFirstAttempt) {
      failFirstAttempt = false
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32000, message: 'active turn already running' },
      }
    }
    return {
      jsonrpc: '2.0',
      id: req.id,
      result: { turn_id: `turn-${count}`, session_id: req.params.session_id },
    }
  })

  const config = resolveConfig({
    HOME: dir,
    TLDA_CONFIG_DIR: dir,
    TLDA_FLEET_SERVER: 'https://tlda.example.ts.net',
    TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
    MUSE_CLOUD_SESSION_ID: sessionId,
    FLEET_ID: 'fleet:99aabbcc',
  })

  const callbacksByStream = new Map()
  let ncClosed = false
  const loadClient = async () => ({
    wsconnect: async () => ({
      close: async () => { ncClosed = true },
    }),
    jetstream: () => ({
      consumers: {
        get: async (stream, durable) => ({
          info: async () => ({ config: { ack_wait: 30_000_000_000 } }),
          consume: async ({ callback }) => {
            let resolveClosed
            const closedPromise = new Promise(resolve => { resolveClosed = resolve })
            callbacksByStream.set(stream, { callback, durable, stop: () => resolveClosed(null) })
            return {
              closed: () => closedPromise,
              stop: () => resolveClosed(null),
            }
          },
        }),
      },
    }),
  })

  const noticesHandled = []
  const listener = await startListener(config, {
    bridgeSock: sockPath,
    loadClient,
    stderr: { write: () => {} },
    onNotice: result => noticesHandled.push(result),
  })
  t.after(() => listener.stop())

  // Wait for both NOTIFY_CLASSES consumers to bind
  for (let i = 0; i < 50 && callbacksByStream.size < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(callbacksByStream.size, 2)

  const [, msgConsumer] = [...callbacksByStream.entries()].find(([s]) => s.includes('MSG')) || [...callbacksByStream.entries()][0]
  const makeMsg = (seq, payload) => {
    const actions = []
    return {
      seq,
      subject: 'tlda.notify.msg.fleet_99aabbcc.msg',
      info: { deliveryCount: seq },
      json: () => payload,
      working: () => actions.push('working'),
      ack: () => actions.push('ack'),
      nak: delay => actions.push(['nak', delay]),
      term: () => actions.push('term'),
      actions,
    }
  }

  const noticePayload = {
    v: 2,
    recipient: 'fleet:99aabbcc',
    text: '📬 worker ← lead · #601. Check inbox().',
    priority: 'normal',
    unread: 1,
    event_ids: [601],
    trace_id: 'trace-601',
  }

  // Delivery 1: MSP returns busy -> createBrokerInbox must nak for redelivery
  const msg1 = makeMsg(1, noticePayload)
  msgConsumer.callback(msg1)
  for (let i = 0; i < 50 && !msg1.actions.some(a => Array.isArray(a) && a[0] === 'nak'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(msg1.actions.includes('working'))
  assert.ok(msg1.actions.some(a => Array.isArray(a) && a[0] === 'nak'), `expected nak, got ${JSON.stringify(msg1.actions)}`)

  // Delivery 2 (redelivery): MSP starts turn -> createBrokerInbox must ack
  const msg2 = makeMsg(2, noticePayload)
  msgConsumer.callback(msg2)
  for (let i = 0; i < 50 && !msg2.actions.includes('ack'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(msg2.actions.includes('ack'), `expected ack, got ${JSON.stringify(msg2.actions)}`)
  assert.equal(requests.length, 2)

  await listener.stop()
  assert.equal(ncClosed, true)
})

test('mspTurnStart reports no-bridge-sock when socket path is absent', async () => {
  const res = await mspTurnStart({
    bridgeSock: '/nonexistent/bridge.sock',
    sessionId: 'sess-1',
    text: 'hello',
  })
  assert.equal(res.ok, false)
  assert.equal(res.mode, 'no-bridge-sock')
})

test('setup.sh merges mcpServers.tlda into settings.json without overwriting existing keys', async t => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const dir = makeTempDir(t)
  const configHome = join(dir, 'config')
  mkdirSync(join(configHome, 'muse'), { recursive: true })
  writeFileSync(join(configHome, 'muse/settings.json'), JSON.stringify({
    provider: 'meta',
    customSetting: 'preserve-me',
    mcpServers: { existing: { type: 'stdio', command: 'echo' } },
  }))
  const setupScript = fileURLToPath(new URL('./setup.sh', import.meta.url))
  chmodSync(setupScript, 0o755)
  execFileSync(setupScript, [], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      XDG_CONFIG_HOME: configHome,
      TLDA_FLEET_SERVER: 'https://tlda.example.ts.net/',
      TLDA_CLOUD_MACHINE: 'muse-cloud-dev',
      MUSE_CLOUD_SESSION_ID: '019a0000-0000-7000-8000-000000000055',
    },
    stdio: 'pipe',
  })
  const merged = JSON.parse(readFileSync(join(configHome, 'muse/settings.json'), 'utf8'))
  assert.equal(merged.customSetting, 'preserve-me')
  assert.deepEqual(merged.mcpServers.existing, { type: 'stdio', command: 'echo' })
  assert.equal(merged.mcpServers.tlda.command, 'node')
  assert.equal(merged.mcpServers.tlda.env.TLDA_FLEET_SERVER, 'https://tlda.example.ts.net')
  assert.equal(merged.mcpServers.tlda.env.TLDA_CLOUD_MACHINE, 'muse-cloud-dev')
  assert.equal(merged.mcpServers.tlda.env.MUSE_CLOUD_SESSION_ID, '019a0000-0000-7000-8000-000000000055')
})

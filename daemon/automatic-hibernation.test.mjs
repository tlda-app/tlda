import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createAgentStatus as currentAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '@nats-io/transport-node'
import { jetstreamManager } from '@nats-io/jetstream'
import { createDaemonBrokerTransport } from './broker-transport.mjs'
import { createMachineRpc } from './machine-rpc.mjs'
import { createTransportProgress } from './transport-progress.mjs'
import { downSubject } from '../shared/fleet-daemon-subjects.mjs'
import { NEED_NATS, startTestBroker } from '../server/lib/test-support/broker.mjs'
import { createTerminalRpc as currentTerminalRpc } from './terminal-rpc.mjs'
import { paneReadyForInput } from '../agent-runtime/status-classifier.mjs'
import { claudeRateLimitMenu } from './agent-status.mjs'

// The same behavioral assertion can run against the original kill handler,
// read from Git in memory. No old service or second runtime is started.
let createTerminalRpc = currentTerminalRpc
let createAgentStatus = currentAgentStatus
if (process.env.AUTO_HIBERNATION_BASELINE_REF) {
  async function originalModule(path) {
    const source = execFileSync('git', ['show', `${process.env.AUTO_HIBERNATION_BASELINE_REF}:${path}`], { encoding: 'utf8' })
      .replace(/from '([.][^']+)'/g, (_match, relative) => `from '${new URL(relative, import.meta.url).href}'`)
    return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  }
  ;({ createTerminalRpc } = await originalModule('daemon/terminal-rpc.mjs'))
  ;({ createAgentStatus } = await originalModule('daemon/agent-status.mjs'))
}

function activityHarness({ advanceClock = () => {}, kind = 'codex', initialPane = 'reasoning quietly', pointLookup = false, onList = () => {} } = {}) {
  let time = 1_000_000
  let pane = initialPane
  let duringCapture = null
  let failCapture = false
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'session-a' }]
  const sent = []
  const status = createAgentStatus({
    getAgents: () => { onList(); return agents },
    ...(pointLookup ? { getAgent: id => agents.find(agent => agent.id === id) } : {}),
    getAdmit: () => admit,
    harnessForAgent: () => ({ kind }),
    isConnected: () => true,
    statusScanMs: 3000,
    now: () => time,
    sendMsg: msg => sent.push(msg),
    capturePane: async () => {
      duringCapture?.()
      if (failCapture) throw new Error('capture unavailable')
      return { stdout: pane }
    },
  })
  const admit = createEvidenceAdmission({ activity: status, now: () => time })
  const evidence = (activity, turnId, atMs = time) => admit({ agentId: 'fleet:a', source: 'transcript', atMs, activity, ...(turnId ? { turnId } : {}) })
  return {
    status, sent, agents, evidence,
    advance: ms => { time += ms; advanceClock(ms) },
    pane: text => { pane = text },
    fail: () => { failCapture = true },
    during: fn => { duringCapture = fn },
    inspect: () => status.inspectIdle('fleet:a', 1200, 'fleet-a'),
  }
}

test('targeted activity and idle checks do not enumerate unrelated bindings', async () => {
  const h = activityHarness({
    kind: 'claude', initialPane: '❯\n? for shortcuts', pointLookup: true,
    onList: () => { throw new Error('unrelated binding table enumerated') },
  })
  h.evidence('thinking', 'turn-1')
  h.evidence('idle', 'turn-1')
  h.advance(1_200_000)
  assert.equal((await h.inspect()).held, false)
  h.agents[0].session_id = 'replacement-session'
  assert.equal((await h.inspect()).held, true, 'a changed targeted binding invalidates previous idle')
})

test('25 minutes with no messages or output holds a live open turn', async t => {
  // Fake Date too: the original implementation has no injected clock. The
  // counterfactual must actually cross its five-second force-close boundary.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const h = activityHarness({ advanceClock: ms => t.mock.timers.tick(ms) })
  h.evidence('thinking', 'turn-1')
  h.status.armAgent('fleet:a')
  await h.status.scanStatus()
  h.advance(25 * 60_000)
  await h.status.scanStatus()
  await h.status.scanStatus()
  assert.deepEqual(h.sent.map(msg => msg.activity), ['thinking'])
  assert.equal((await h.inspect()).reason, 'harness-turn-open')
})

test('a positively completed truly idle turn qualifies after the configured threshold', async () => {
  const h = activityHarness({ kind: 'claude', initialPane: '❯\n? for shortcuts' })
  h.evidence('thinking', 'turn-1')
  h.evidence('idle', 'turn-1')
  h.advance(1_199_000)
  assert.equal((await h.inspect()).held, true)
  h.advance(1000)
  assert.equal((await h.inspect()).held, false)
})

test('an old turn-close cannot close a new turn', async () => {
  const h = activityHarness()
  h.evidence('thinking', 'turn-1')
  h.evidence('thinking', 'turn-2')
  h.evidence('idle', 'turn-1')
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).reason, 'harness-turn-open')
})

test('a delayed turn-complete is not outvoted by a newer pane observation', async () => {
  const h = activityHarness({ kind: 'claude' })
  h.evidence('thinking', 'turn-1')
  h.advance(10_000)
  await h.inspect()
  h.evidence('idle', 'turn-1', 1_005_000)
  h.pane('❯\n? for shortcuts')
  h.advance(20 * 60_000)
  assert.equal((await h.inspect()).held, false)
})

test('work beginning while the candidate pane is captured vetoes the stale idle observation', async () => {
  const h = activityHarness()
  h.evidence('idle', 'turn-1')
  h.advance(25 * 60_000)
  h.during(() => {
    h.advance(1)
    h.evidence('thinking', 'turn-2')
  })
  assert.equal((await h.inspect()).held, true)
})

test('failed capture, changed binding and reconnect invalidation cannot authorize a kill', async () => {
  const failed = activityHarness()
  failed.evidence('idle', 'turn-1')
  failed.advance(25 * 60_000)
  failed.fail()
  assert.equal((await failed.inspect()).reason, 'local-idle-unconfirmed')

  const moved = activityHarness()
  moved.evidence('idle', 'turn-1')
  moved.advance(25 * 60_000)
  moved.during(() => { moved.agents[0].session_id = 'session-b' })
  assert.equal((await moved.inspect()).reason, 'activity-binding-changed')

  const reconnect = activityHarness()
  reconnect.evidence('idle', 'turn-1')
  reconnect.advance(25 * 60_000)
  reconnect.status.invalidateIdle()
  assert.equal((await reconnect.inspect()).held, true)
})

test('a cold unknown pane does not become idle merely because 25 minutes passed', async () => {
  const h = activityHarness()
  await h.inspect()
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).reason, 'local-idle-unconfirmed')
})

test('an idle composer and footer with unparsed text is not positive idle evidence', () => {
  for (const [kind, frame] of [
    ['claude', '❯\n? for shortcuts'],
    ['muse', '❯\n⏵⏵ bypass permissions on'],
    ['agy', '>\n? for shortcuts'],
    ['goose', '🪿 Enter to send'],
  ]) {
    assert.equal(paneReadyForInput(kind, frame), true, kind)
    for (const extra of ['unparsed extra line', 'arbitrary refusal text', '\x1b[2munparsed dim text\x1b[0m']) {
      const lines = frame.split('\n')
      for (let position = 0; position <= lines.length; position++) {
        const unparsed = [...lines.slice(0, position), extra, ...lines.slice(position)].join('\n')
        assert.equal(paneReadyForInput(kind, unparsed), false, `${kind}: line ${position}`)
      }
    }
    assert.equal(paneReadyForInput(kind, `${frame} extra text`), false, `${kind}: footer text`)
  }
  assert.equal(paneReadyForInput('claude', '❯ unsent text\n? for shortcuts'), false)
  assert.equal(paneReadyForInput('codex', '›\n? for shortcuts'), false)
})

test('unparsed composer frames invalidate a previously confirmed local idle state', async () => {
  for (const extra of ['unparsed extra line', '\x1b[2munparsed dim text\x1b[0m']) {
    const h = activityHarness({ kind: 'muse', initialPane: '❯\n? for shortcuts' })
    h.evidence('idle', 'turn-1')
    await h.inspect()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, false, 'positive idle control must first qualify')
    h.pane(`${extra}\n❯\n? for shortcuts`)
    const decision = await h.inspect()
    assert.equal(decision.held, true)
    assert.equal(decision.activity, 'unknown')
    assert.equal(decision.idleSinceMs, null)
    h.pane('❯\n? for shortcuts')
    assert.equal((await h.inspect()).held, true, 'idle must start again after the unknown frame')
    h.advance(20 * 60_000)
    assert.equal((await h.inspect()).held, false)
  }
})

test('a stale work edge invalidates an older idle fact instead of licensing hibernation', async () => {
  const h = activityHarness()
  h.evidence('idle', 'turn-1')
  h.advance(25 * 60_000)
  h.evidence('thinking', 'turn-2', 1_001_000)
  assert.equal((await h.inspect()).held, true)
})

// The hold reads the daemon's broker link: unusable while disconnected or while
// records sit behind a failing publish, usable when quiet.
test('transport hold distinguishes a stalled publish from a genuinely quiet link', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hibernation-transport-'))
  const broker = await startTestBroker(dir)
  const quiet = { log() {}, info() {}, warn() {}, error() {} }
  const link = createDaemonBrokerTransport({
    serverUrl: broker.wsUrl, token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), log: quiet, onFrame() {},
  })
  t.after(() => { link.close(); broker.stop(); rmSync(dir, { recursive: true, force: true }) })
  assert.equal(link.inspect().reason, 'transport-disconnected')
  await link.start()
  assert.equal(link.inspect().usable, true, 'a connected, quiet link is usable')

  // No UP stream yet, so a record cannot be stored and stays buffered.
  link.send({ type: 'daemon-warning', operation_id: 'hold-1', text: 'held' })
  await link.flush()
  assert.equal(link.inspect().reason, 'transport-send-stalled')
  assert.equal(link.inspect().pending, 1)

  const server = await connect({ servers: broker.natsUrl, user: 'tlda-server', pass: broker.password })
  t.after(() => server.close())
  await (await jetstreamManager(server)).streams.add({ name: 'UP', subjects: ['up.*.*'] })
  const deadline = Date.now() + 10_000
  while (!link.inspect().usable && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual([link.inspect().usable, link.inspect().pending], [true, 0], 'the retried publish clears the hold')
})

// The hold the daemon applies (bin/fleet-daemon.mjs): its broker link and its
// requests to the server. Every PubAck succeeds here; what stalls is the
// server, which never answers.
test('transport hold: an unanswered request past the drought holds, an answer releases it', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hibernation-progress-'))
  const broker = await startTestBroker(dir)
  let time = Date.now()
  const quiet = { log() {}, info() {}, warn() {}, error() {} }
  let machineRpc
  const link = createDaemonBrokerTransport({
    serverUrl: broker.wsUrl, token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), log: quiet, onFrame: msg => machineRpc.handleReply(msg),
  })
  machineRpc = createMachineRpc({ sendMsg: msg => link.send(msg), now: () => time })
  const progress = createTransportProgress({
    link, now: () => time, setIntervalFn: () => null,
    pendingRequests: () => machineRpc.pendingReplyCount(), lastMatchedReplyAt: () => machineRpc.lastMatchedReplyAt(),
  })
  const server = await connect({ servers: broker.natsUrl, user: 'tlda-server', pass: broker.password })
  t.after(async () => { machineRpc.clearPending('test over'); link.close(); await server.close(); broker.stop(); rmSync(dir, { recursive: true, force: true }) })
  await link.start()
  assert.equal(progress.inspect().usable, true, 'quiet, nothing waiting')

  // The daemon asks; the server hears it and does not answer.
  const heard = []
  const asks = server.subscribe('daemon-up.>', { callback: (_err, m) => heard.push(m.json()) })
  t.after(() => asks.unsubscribe())
  await server.flush()
  const answer = machineRpc.requestWithReply({ type: 'source-proposal-admit' }, { timeoutMs: 600_000 }).catch(error => error)
  const deadline = Date.now() + 5000
  while (!heard.some(m => m.type === 'source-proposal-admit') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
  const asked = heard.find(m => m.type === 'source-proposal-admit')
  assert.ok(asked, 'the request reached the broker')
  assert.equal(link.inspect().usable, true, 'the link itself is healthy')
  time += 170_000
  assert.equal(progress.inspect().usable, true, 'inside the drought')
  time += 20_000
  assert.equal(progress.inspect().reason, 'transport-send-stalled')

  // The server answers: the hold lifts.
  server.publish(downSubject('mini:testing'), JSON.stringify({ id: asked.id, result: { ok: true } }))
  assert.deepEqual(await answer, { ok: true })
  assert.equal(progress.inspect().usable, true)
})

function killHarness(guardAutomaticHibernation) {
  const calls = []
  const row = { id: 'fleet:a', sessionId: 'session-a', tmuxSession: 'fleet-a' }
  const rpc = createTerminalRpc({
    tmuxArgs: [], alivenessCache: new Map(),
    onSessionInventoryChanged() {},
    resolveTerminalAgent: () => row,
    validateTmuxOwner: () => true,
    guardAutomaticHibernation,
    execFileImpl: async (_command, args) => { calls.push(args); return { stdout: '' } },
  })
  return { rpc, calls, row }
}
const automatic = { agent_id: 'fleet:a', automatic_hibernation: { idle_seconds: 1200 } }

test('automatic busy condition holds at the actual kill handler without invoking tmux kill', async () => {
  const h = killHarness(async () => ({ held: true, reason: 'harness-turn-open' }))
  const result = await h.rpc.handlers['kill-session'](automatic)
  assert.equal(result.held, true)
  assert.equal(h.calls.some(args => args[0] === 'kill-session'), false)
})

test('truly idle condition kills then observes disappearance; manual kill bypasses the automatic guard', async () => {
  const h = killHarness(async () => ({ held: false }))
  assert.equal((await h.rpc.handlers['kill-session'](automatic)).hibernated, true)
  assert.deepEqual(h.calls.map(args => args[0]), ['kill-session', 'list-sessions'])

  const manual = killHarness(() => { throw new Error('manual operation must not consult automatic policy') })
  assert.equal((await manual.rpc.handlers['kill-session']({ agent_id: 'fleet:a' })).ok, true)
  assert.deepEqual(manual.calls.map(args => args[0]), ['kill-session'])
})

test('unknown guard, malformed condition, and a binding race all hold without killing', async () => {
  for (const guard of [undefined, async () => { throw new Error('probe failed') }]) {
    const h = killHarness(guard)
    assert.equal((await h.rpc.handlers['kill-session'](automatic)).held, true)
    assert.equal(h.calls.length, 0)
  }
  const malformed = killHarness(async () => ({ held: false }))
  assert.equal((await malformed.rpc.handlers['kill-session']({ ...automatic, automatic_hibernation: {} })).held, true)
  const race = killHarness(async () => { race.row.sessionId = 'session-b'; return { held: false } })
  assert.equal((await race.rpc.handlers['kill-session'](automatic)).reason, 'terminal-binding-changed')
  assert.equal(race.calls.length, 0)
})

// Captured from a live Claude Code 2.1.325 pane parked on the rate-limit menu.
const RATE_LIMIT_MENU_PANE = readFileSync(new URL('./fixtures/claude-rate-limit-menu.pane.txt', import.meta.url), 'utf8')

test('a Claude pane parked on the rate-limit menu is a completed turn eligible for hibernation', async () => {
  const h = activityHarness({ kind: 'claude', initialPane: RATE_LIMIT_MENU_PANE })
  h.evidence('thinking', 'turn-1')
  h.evidence('idle', 'turn-1')
  await h.inspect()
  h.advance(1_199_000)
  assert.equal((await h.inspect()).reason, 'local-idle-threshold')
  h.advance(1000)
  const decision = await h.inspect()
  assert.equal(decision.held, false)
  assert.equal(decision.reason, 'local-idle-confirmed')
})

test('only the whole rate-limit menu frame reads as idle', async () => {
  assert.equal(claudeRateLimitMenu(RATE_LIMIT_MENU_PANE), true)
  const variants = {
    'different first option': RATE_LIMIT_MENU_PANE.replace('Stop and wait for limit to reset', 'Yes, allow once'),
    'trust dialog title': RATE_LIMIT_MENU_PANE.replace('What do you want to do?', 'Do you trust the files in this folder?'),
    'unparsed line in menu': RATE_LIMIT_MENU_PANE.replace('    \x1b[38;5;246m3. ', 'unparsed text\n    \x1b[38;5;246m3. '),
    'missing guide': RATE_LIMIT_MENU_PANE.replace(/.*confirm.*\n/, ''),
    'no rule': RATE_LIMIT_MENU_PANE.replace(/─+/, ''),
  }
  for (const [name, pane] of Object.entries(variants)) {
    assert.notEqual(pane, RATE_LIMIT_MENU_PANE, `${name}: variant must differ`)
    assert.equal(claudeRateLimitMenu(pane), false, name)
    const h = activityHarness({ kind: 'claude', initialPane: pane })
    h.evidence('idle', 'turn-1')
    await h.inspect()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).reason, 'local-idle-unconfirmed', name)
  }
  // Another harness drawing the same text is not a Claude rate-limit menu.
  const codex = activityHarness({ kind: 'codex', initialPane: RATE_LIMIT_MENU_PANE })
  codex.evidence('idle', 'turn-1')
  await codex.inspect()
  codex.advance(25 * 60_000)
  assert.equal((await codex.inspect()).reason, 'local-idle-unconfirmed')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createTerminalNoticeGate,
  noticeGateStateFileFor,
  isInboxNoticeText,
  isPaneBusyForInboxCoalesce,
} from '../mcp-server/lib/terminal-notice-gate.mjs'

const CONFIG_DIR_FIXTURE = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gate-cfg-'))
process.env.FLEET_ID = 'fleet:notice-gate-agent'
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'notice-gate-test'
process.env.TLDA_PANE_INPUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gate-locks-'))
fs.writeFileSync(path.join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: notice-gate-test',
  '  values:',
  '    notice-gate-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const {
  deliverChannelNotice,
  handleFleetTool,
  __setFleetTransportForTest,
  __resetTerminalNoticeGateForTest,
} = await import('../mcp-server/fleet-tools.mjs')

const AGY_BUSY_PANE = [
  '▸ Thought for 3s, 412 tokens',
  '● run_command(git status)',
  '──────────────────────────────────────────────────',
  '> ',
  '──────────────────────────────────────────────────',
  'esc to cancel                     Gemini 4 Argon · high',
].join('\n')

const AGY_COMPACTING_PANE = [
  '▸ Summarizing conversation history…',
  'Compacting context window…',
  '──────────────────────────────────────────────────',
  '> ',
  '──────────────────────────────────────────────────',
  'esc to cancel                     Gemini 4 Argon · high',
].join('\n')

const AGY_IDLE_PANE = [
  '▸ Thought for 2s, 180 tokens',
  'Done.',
  '──────────────────────────────────────────────────',
  '> ',
  '──────────────────────────────────────────────────',
  '? for shortcuts                   Gemini 4 Argon · high',
].join('\n')

const CODEX_BUSY_PANE = [
  '• Working (9s • esc to interrupt)',
  '',
  '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  GPT-6-Astra high · /example/work · Task',
].join('\n')

const CODEX_COMPACTING_PANE = [
  'Compacting conversation…',
  '',
  '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  GPT-6-Astra high · /example/work · Task',
].join('\n')

const CODEX_IDLE_PANE = [
  'Finished task.',
  '',
  '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  GPT-6-Astra high · /example/work · Task',
].join('\n')

test('a reloaded pane notice retains submitted source IDs and accepts legacy records without them', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-reload-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const scope = { agentId: 'fleet:offline', session: 'offline-pane' }
  const gate = createTerminalNoticeGate({ stateDir })
  gate.noteNoticeSubmitted({ ...scope, text: 'Check your inbox()', eventIds: [901, '901', 903] })
  const reload = () => createTerminalNoticeGate({ stateDir }).loadState(scope)
  assert.deepEqual(reload().unconsumedNotice.eventIds, ['901', '903'])
  assert.deepEqual(reload().ackedEventIds, [])

  const file = noticeGateStateFileFor('session:' + scope.session, stateDir)
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete legacy.unconsumedNotice.eventIds
  fs.writeFileSync(file, JSON.stringify(legacy))
  assert.deepEqual(reload().unconsumedNotice.eventIds, [])
  assert.equal(reload().unconsumedNotice.session, scope.session)
})

test('isInboxNoticeText and isPaneBusyForInboxCoalesce classify inbox notices and busy/compacting/idle panes across harnesses', () => {
  assert.equal(isInboxNoticeText('📬 Check your inbox(). You have a message from skip: hi (2 unread)'), true)
  assert.equal(isInboxNoticeText('📬 Custom directive without inbox call'), false)

  assert.equal(isPaneBusyForInboxCoalesce('agy', AGY_BUSY_PANE), true)
  assert.equal(isPaneBusyForInboxCoalesce('agy', AGY_COMPACTING_PANE), true)
  assert.equal(isPaneBusyForInboxCoalesce('agy', AGY_IDLE_PANE), false)

  assert.equal(isPaneBusyForInboxCoalesce('codex', CODEX_BUSY_PANE), true)
  assert.equal(isPaneBusyForInboxCoalesce('codex', CODEX_COMPACTING_PANE), true)
  assert.equal(isPaneBusyForInboxCoalesce('codex', CODEX_IDLE_PANE), false)
})

test('a full read binds only ID-less writes observed for this inbox before the fetch, across gate reload', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-publication-'))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const reload = () => createTerminalNoticeGate({ stateDir })
  const scope = { harness: 'agy', session: 'pane', agentId: 'fleet:fixture' }
  const old = 'NOTIFY/1/1024', other = 'NOTIFY/1/2048'
  const gate = reload()
  gate.observePublication(scope, old)
  const publicationsAtRead = reload().publicationsBeforeRead(scope)
  assert.equal(publicationsAtRead.length, 1)
  assert.deepEqual(reload().publicationsBeforeRead({ ...scope, agentId: 'fleet:other' }), [])
  gate.observePublication(scope, other)
  gate.noteInboxRead({ ...scope, publicationsAtRead, drainedAll: false })
  assert.equal(reload().readReason({ ...scope, publication: old }), null)
  gate.noteInboxRead({ ...scope, publicationsAtRead, drainedAll: true })
  assert.equal(reload().readReason({ ...scope, publication: old }), 'publication-already-drained')
  assert.equal(reload().readReason({ ...scope, publication: other }), null)
  assert.equal(reload().readReason({ ...scope, publication: old, agentId: 'fleet:other' }), null)
})

test('AGY compares source membership on this pane, including partial reads and mixed batches', async () => {
  let now = 20_000
  const gate = createTerminalNoticeGate({ stateDir: null, now: () => now })
  const scope = { harness: 'agy', agentId: 'fleet:offline', session: 'pane-a', text: 'Check your inbox()' }
  const offer = (eventIds, overrides = {}) => gate.evaluateNotice({
    ...scope, eventIds, fromBroker: true, unread: 2, getPaneText: () => AGY_IDLE_PANE, ...overrides,
  })
  gate.noteNoticeSubmitted({ ...scope, eventIds: [901] })
  assert.equal((await offer([899])).action, 'hold') // Lower ID, never submitted.
  now += 5000
  assert.equal((await offer([899])).action, 'deliver')
  gate.noteNoticeSubmitted({ ...scope, eventIds: [899] })
  now += 5000
  assert.equal((await offer([901,899])).reason, 'events-already-submitted')
  assert.equal((await offer([901,903])).action, 'deliver')
  assert.equal((await offer([901], {session: 'pane-b'})).reason, 'fresh-notice')
  gate.noteInboxRead({ ...scope, eventIds: [899], drainedAll: false })
  assert.equal((await offer([899])).reason, 'events-already-acked')
  assert.equal((await offer([901,899])).reason, 'events-already-submitted')
  assert.equal((await offer([902], { getPaneText() { throw Error('offline') } })).action, 'hold')
  assert.equal((await offer([902], { getPaneText: () => '' })).action, 'hold')
  assert.equal((await offer([902], { getPaneText: () => AGY_BUSY_PANE, priority: 'urgent' })).action, 'coalesce')
  assert.equal((await offer([902], { getPaneText: () => AGY_BUSY_PANE, unread: 0 })).action, 'coalesce')
})

test('busy-turn and compacting coalescing queues at most one Check your inbox() per inbox() cycle across agy and codex', async () => {
  let clock = 1_000_000
  const gate = createTerminalNoticeGate({ stateDir: null, now: () => clock, burstCoalesceMs: 2_500 })

  for (const [harness, busyPane, compactPane, idlePane] of [
    ['agy', AGY_BUSY_PANE, AGY_COMPACTING_PANE, AGY_IDLE_PANE],
    ['codex', CODEX_BUSY_PANE, CODEX_COMPACTING_PANE, CODEX_IDLE_PANE],
  ]) {
    const scope = { agentId: `fleet:${harness}-1`, session: `${harness}-sess-1`, harness }

    // 1st message arrives mid-turn -> delivered once
    const first = await gate.evaluateNotice({
      ...scope,
      text: '📬 Check your inbox(). You have a message from skip: first (1 unread)',
      eventIds: [201],
      unread: 1,
      fromBroker: true,
      getPaneText: async () => busyPane,
    })
    assert.equal(first.action, 'deliver')
    gate.noteNoticeSubmitted({ ...scope, text: '📬 Check your inbox(). first', eventIds: [201] })

    // Busy panes receive no additional input. AGY retains each distinct
    // ordinary source on the broker until its current turn reads the inbox.
    for (const [id, offsetMs, pane] of [
      [202, 5_000, busyPane],
      [203, 20_000, compactPane],
      [204, 45_000, busyPane],
    ]) {
      clock += offsetMs
      const next = await gate.evaluateNotice({
        ...scope,
        text: `📬 Check your inbox(). You have a message from skip: msg ${id}`,
        eventIds: [id],
        unread: id - 200,
        fromBroker: true,
        getPaneText: async () => pane,
      })
      assert.equal(next.action, harness === 'agy' ? 'hold' : 'coalesce')
      assert.equal(next.reason, 'busy-pane-unconsumed-notice')
    }

    // Turn finishes and runs inbox(), acknowledging 201..204
    clock += 5_000
    gate.noteInboxRead({ agentId: scope.agentId, session: scope.session, eventIds: [201, 202, 203, 204], drainedAll: true })

    // Replayed/straggler notifications for 201..204 (or older 199) are suppressed!
    for (const staleId of [204, 202, 199]) {
      const stale = await gate.evaluateNotice({
        ...scope,
        text: `📬 Check your inbox(). stale ${staleId}`,
        eventIds: [staleId],
        unread: 1,
        fromBroker: true,
        getPaneText: async () => idlePane,
      })
      assert.equal(stale.action, 'suppress', `${harness} stale event ${staleId} suppressed after inbox()`)
    }

    // Brand-new message 205 arriving while agent is mid-turn AFTER inbox() ran -> delivered once, then 206 coalesces!
    const freshAfterInbox = await gate.evaluateNotice({
      ...scope,
      text: '📬 Check your inbox(). fresh 205',
      eventIds: [205],
      unread: 1,
      fromBroker: true,
      getPaneText: async () => busyPane,
    })
    assert.equal(freshAfterInbox.action, 'deliver')
    gate.noteNoticeSubmitted({ ...scope, text: '📬 Check your inbox(). fresh 205', eventIds: [205] })

    clock += 10_000
    const secondAfterInbox = await gate.evaluateNotice({
      ...scope,
      text: '📬 Check your inbox(). fresh 206',
      eventIds: [206],
      unread: 2,
      fromBroker: true,
      getPaneText: async () => busyPane,
    })
    assert.equal(secondAfterInbox.action, harness === 'agy' ? 'hold' : 'coalesce')
  }
})

test('completed Codex replies about working do not swallow later unread notices', async () => {
  let clock = 1_000_000
  const gate = createTerminalNoticeGate({ stateDir: null, now: () => clock })
  const scope = { agentId: 'fleet:codex-recovery', session: 'codex-recovery', harness: 'codex' }
  gate.noteNoticeSubmitted({ ...scope, text: 'Check your inbox(). Earlier message', eventIds: [201] })
  clock += 60_000

  // The delayed agent's completed reply contained "I'll keep working".
  // The broad case-insensitive word check mistook that prose for a spinner.
  for (const reply of ["I'll keep working on that combined Outline.", 'I was thinking about the controls.']) {
    const pane = `${reply}\nWorked for 12m 24s\n${CODEX_IDLE_PANE}`
    assert.equal(isPaneBusyForInboxCoalesce('codex', pane), false)
    const decision = await gate.evaluateNotice({
      ...scope, text: 'Check your inbox(). New message', eventIds: [202], unread: 2,
      fromBroker: true, getPaneText: async () => pane,
    })
    assert.equal(decision.action, 'deliver')
    assert.equal(decision.reason, 'idle-recovery-after-unconsumed')
    assert.equal(isPaneBusyForInboxCoalesce('codex', `${reply}\n${CODEX_BUSY_PANE}`), true)
  }
})

test('idle recovery allows one fresh notice if compaction dropped the queued turn and unread mail remains, while suppressing if server unread is 0', async () => {
  let clock = 5_000_000
  const gate = createTerminalNoticeGate({ stateDir: null, now: () => clock, burstCoalesceMs: 2_500 })
  const scope = { agentId: 'fleet:agy-rec', session: 'agy-rec-sess', harness: 'agy' }

  gate.noteInboxRead({ agentId: scope.agentId, session: scope.session, eventIds: [10], drainedAll: true })
  clock += 1_000

  // Notice 11 submitted mid-turn
  assert.equal((await gate.evaluateNotice({
    ...scope,
    text: '📬 Check your inbox(). msg 11',
    eventIds: [11],
    unread: 1,
    fromBroker: true,
    getPaneText: async () => AGY_BUSY_PANE,
    queryUnreadCount: async () => 1,
  })).action, 'deliver')
  gate.noteNoticeSubmitted({ ...scope, text: '📬 Check your inbox(). msg 11', eventIds: [11] })

  // 10s later pane is genuinely idle (e.g. compaction swallowed queued input) and unread=2 -> allow 1 recovery poke!
  clock += 10_000
  const recovery = await gate.evaluateNotice({
    ...scope,
    text: '📬 Check your inbox(). msg 12',
    eventIds: [12],
    unread: 2,
    fromBroker: true,
    getPaneText: async () => AGY_IDLE_PANE,
    queryUnreadCount: async () => 2,
  })
  assert.equal(recovery.action, 'deliver')
  assert.equal(recovery.reason, 'idle-recovery-after-unconsumed')

  // If server unread is 0 (e.g. another sidecar drained inbox), suppress instead of poking empty inbox;
  // but a zero-unread wiretap (`unread: 0`, fresh eventIds `[13]`) still delivers!
  const drained = await gate.evaluateNotice({
    ...scope,
    text: '📬 Check your inbox(). already read elsewhere',
    eventIds: [12],
    unread: 1,
    fromBroker: true,
    getPaneText: async () => AGY_IDLE_PANE,
    queryUnreadCount: async () => 0,
  })
  assert.equal(drained.action, 'suppress')
  assert.equal(drained.reason, 'server-unread-zero')

  const wiretap = await gate.evaluateNotice({
    ...scope,
    text: '📬 Check your inbox(). wiretap 13',
    eventIds: [13],
    unread: 0,
    fromBroker: true,
    getPaneText: async () => AGY_IDLE_PANE,
    queryUnreadCount: async () => 0,
  })
  assert.equal(wiretap.action, 'deliver')
})

function tmuxAvailable() {
  try {
    execFileSync('tmux', ['-V'], { timeout: 5000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const skipWithoutTmux = tmuxAvailable() ? false : 'tmux not available'

test('end-to-end Agy tmux pane + handleFleetTool(inbox): 4 mid-turn messages submit 1 notice, peek does not clear watermark, acking inbox() suppresses post-read replays across agy/muse/claude', { skip: skipWithoutTmux }, async () => {
  __resetTerminalNoticeGateForTest()
  const session = `agy-coalesce-e2e-${process.pid}`
  const marker = 'AGY-SUBMITTED:'
  const paneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-coalesce-pane-'))
  const paneScript = path.join(paneDir, 'pane.mjs')

  // Simulates a live busy Agy TUI (`> ` composer + `esc to cancel` footer) that
  // queues submitted lines mid-turn and echoes each submitted line with `AGY-SUBMITTED:`.
  fs.writeFileSync(paneScript, `
process.stdin.setRawMode(true)
const received = []
let buf = ''
function draw() {
  const lines = [
    '▸ Thought for 4s, 512 tokens',
    ...received.map(r => '${marker}' + r),
    '──────────────────────────────────────────────────',
    '> ' + buf,
    '──────────────────────────────────────────────────',
    'esc to cancel                     Gemini 4 Argon · high',
  ]
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'))
}
process.stdin.on('data', d => {
  const s = d.toString('utf8').replace(/\\x1b\\[20[01]~/g, '')
  for (const ch of s) {
    if (ch === '\\r' || ch === '\\n') {
      if (!buf) continue
      received.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  draw()
})
draw()
setTimeout(() => process.exit(0), 60000)
`)

  execFileSync('tmux', ['new-session', '-d', '-x', '160', '-y', '25', '-s', session, 'sh', '-c', `stty -echo; exec ${process.execPath} ${paneScript}`], { timeout: 5000 })
  const capture = () => execFileSync('tmux', ['capture-pane', '-p', '-J', '-t', session], { timeout: 5000, encoding: 'utf8' })
  for (let i = 0; i < 50 && !capture().includes('esc to cancel'); i++) execFileSync('sleep', ['0.1'])

  const prevHarness = process.env.FLEET_HARNESS
  const prevSession = process.env.FLEET_TMUX_SESSION
  process.env.FLEET_HARNESS = 'agy'
  process.env.FLEET_TMUX_SESSION = session

  let unreadRows = [
    { id: 501, from: 'fleet:skip', text: 'msg 1', timestamp: '2026-11-15T00:00:01Z' },
    { id: 502, from: 'fleet:skip', text: 'msg 2', timestamp: '2026-11-15T00:00:02Z' },
    { id: 503, from: 'fleet:skip', text: 'msg 3', timestamp: '2026-11-15T00:00:03Z' },
    { id: 504, from: 'fleet:skip', text: 'msg 4', timestamp: '2026-11-15T00:00:04Z' },
  ]

  __setFleetTransportForTest({
    ephemeral: async (type, params) => {
      if (type === 'unread-count') return { count: unreadRows.length }
      if (type === 'my-task') {
        return {
          inbox_view: 'default',
          task: null,
          tasks: [],
          messages: unreadRows,
          counts: { tasks: 0, messages: unreadRows.length, messages_truncated: false },
        }
      }
      if (type === 'ack-inbox') {
        const acked = new Set(params.event_ids || [])
        unreadRows = unreadRows.filter(r => !acked.has(r.id))
        return { ok: true, event_ids: params.event_ids }
      }
      throw new Error(`unexpected transport op: ${type}`)
    },
  })

  const submittedLines = () => capture().split('\n').filter(l => l.startsWith(marker))

  try {
    // 4 messages arrive while Agy is mid-turn (`esc to cancel`)
    for (const id of [501, 502, 503, 504]) {
      const ok = await deliverChannelNotice(
        `📬 Check your inbox(). You have a message from skip: msg ${id}`,
        { event_type: 'notification', priority: id === 504 ? 'urgent' : 'normal', eventIds: [id], unread: id - 500, fromBroker: true },
        {},
      )
      assert.equal(ok, id === 502 || id === 503 ? 'hold' : true)
    }

    assert.equal(submittedLines().length, 1, 'exactly 1 Check your inbox() submitted across 4 mid-turn arrivals')
    assert.match(submittedLines()[0], /msg 501/)

    // `inbox({ peek: true })` must NOT mark 501..504 read or clear the unconsumed notice latch
    await handleFleetTool('inbox', { peek: true })
    assert.equal(unreadRows.length, 4)

    // Real acknowledging `inbox({})` drains 501..504 and updates watermark
    await handleFleetTool('inbox', {})
    assert.equal(unreadRows.length, 0)

    // Post-inbox() replay of 503 (or older 499) on agy AND muse is suppressed without typing!
    const replayAgy = await deliverChannelNotice(
      '📬 Check your inbox(). You have a message from skip: msg 503',
      { event_type: 'notification', eventIds: [503], unread: 1, fromBroker: true },
      {},
    )
    assert.equal(replayAgy, true)
    assert.equal(submittedLines().length, 1, 'post-inbox() replay did not submit a second prompt into Agy')

    process.env.FLEET_HARNESS = 'muse'
    const replayMuse = await deliverChannelNotice(
      '📬 Check your inbox(). You have a message from skip: msg 502',
      { event_type: 'notification', eventIds: [502], unread: 1, fromBroker: true },
      {},
    )
    assert.equal(replayMuse, true)
  } finally {
    if (prevHarness === undefined) delete process.env.FLEET_HARNESS
    else process.env.FLEET_HARNESS = prevHarness
    if (prevSession === undefined) delete process.env.FLEET_TMUX_SESSION
    else process.env.FLEET_TMUX_SESSION = prevSession
    try {
      execFileSync('tmux', ['kill-session', '-t', session], { timeout: 5000 })
    } catch {
      /* test cleanup when tmux session already exited */
    }
    fs.rmSync(paneDir, { recursive: true, force: true })
  }
})

test('parkedDoorbell: a doorbell typed into a pane is still recognised after inbox() reads it, and reads as read', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gate-parked-'))
  let clock = 1_000
  const gate = createTerminalNoticeGate({ stateDir, now: () => clock })
  const scope = { agentId: 'fleet:a', session: 'fleet-a' }
  const B1 = '📬 Check your inbox(). You have a message from x: B1'
  const holds = held => text => text === held
  assert.equal(gate.parkedDoorbell({ ...scope, holds: holds(B1) }), null, 'nothing typed yet')
  gate.noteNoticeSubmitted({ ...scope, harness: 'agy', text: B1, eventIds: [7] })
  assert.deepEqual(gate.parkedDoorbell({ ...scope, holds: holds(B1) }), { text: B1, read: false })
  clock += 10
  gate.noteInboxRead({ ...scope, harness: 'agy', eventIds: [7], drainedAll: true })
  assert.equal(gate.loadState(scope).unconsumedNotice, null)
  assert.deepEqual(gate.parkedDoorbell({ ...scope, holds: holds(B1) }), { text: B1, read: true })
  // A second process on the same pane reads the same record from disk.
  assert.deepEqual(createTerminalNoticeGate({ stateDir, now: () => clock }).parkedDoorbell({ session: 'fleet-a', holds: holds(B1) }), { text: B1, read: true })
  assert.equal(gate.parkedDoorbell({ agentId: 'fleet:a', session: 'fleet-other', holds: holds(B1) }), null, 'another pane was never given it')
  assert.equal(gate.parkedDoorbell({ ...scope, holds: holds('a person typed this') }), null)
})

test('parkedDoorbell: the typed record is bounded and a doorbell typed again after a read is unread', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-gate-parked-'))
  let clock = 1_000
  const gate = createTerminalNoticeGate({ stateDir, now: () => clock })
  const scope = { agentId: 'fleet:a', session: 'fleet-a' }
  const doorbell = n => `📬 Check your inbox(). You have a message from x: ${n}`
  for (let n = 0; n < 12; n++) { clock += 1; gate.noteNoticeSubmitted({ ...scope, harness: 'agy', text: doorbell(n), eventIds: [100 + n] }) }
  assert.equal(gate.loadState(scope).typedNotices.length, 8)
  assert.equal(gate.parkedDoorbell({ ...scope, holds: text => text === doorbell(0) }), null, 'the oldest records age out')
  clock += 1
  gate.noteInboxRead({ ...scope, harness: 'agy', eventIds: [], drainedAll: true })
  clock += 1
  gate.noteNoticeSubmitted({ ...scope, harness: 'agy', text: doorbell(11), eventIds: [200] })
  assert.deepEqual(gate.parkedDoorbell({ ...scope, holds: text => text === doorbell(11) }), { text: doorbell(11), read: false },
    'the same text typed again after the read points at mail that read never saw')
})

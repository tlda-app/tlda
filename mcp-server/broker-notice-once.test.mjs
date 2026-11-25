// One broker notification reaches the agent once, on each harness, whether the
// reader was bound when it was published (live) or bound later (held, then
// bound). The broker is an in-process stand-in for the agent's two durable
// consumers with the redelivery rules the inbox relies on (nak delay, ack_wait
// without progress); the inbox, the harness surface and the panes are real.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const AGENT = 'fleet:notice-once'
process.env.FLEET_ID = AGENT
const configDir = mkdtempSync(join(tmpdir(), 'broker-notice-once-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'notice-once-test'
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: notice-once-test',
  '  values:',
  '    notice-once-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { createBrokerInbox } = await import('./lib/broker-inbox.mjs')
const { NOTIFY_STREAM, notifySubject } = await import('../shared/fleet-notify-subjects.mjs')
const { surfaceBrokerNotice, initFleet, recordInboxNoticeRead, __resetTerminalNoticeGateForTest, __closeFleetChannelForTest } = await import('./fleet-tools.mjs')
// initFleet opens the fleet channel, which would keep reconnecting to nothing.
test.after(() => __closeFleetChannelForTest())

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const MARKER = 'PANE-RECEIVED:'

// --- the broker stand-in -------------------------------------------------

function fakeBroker({ ackWaitMs = 30_000 } = {}) {
  const callbacks = new Map() // class -> consume callback, once bound
  const stored = []
  const classOf = stream => Object.keys(NOTIFY_STREAM).find(cls => NOTIFY_STREAM[cls] === stream)
  let seq = 0
  function offer(record) {
    record.deliveryCount++
    let settled = false
    let timer = null
    const lease = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { if (!settled) { settled = true; offer(record) } }, ackWaitMs)
      timer.unref?.()
    }
    const settle = () => { settled = true; clearTimeout(timer) }
    lease()
    callbacks.get(record.cls)({
      subject: record.subject,
      seq: record.seq,
      info: { deliveryCount: record.deliveryCount, streamSequence: record.seq, timestampNanos: record.at * 1e6 },
      json: () => JSON.parse(record.data),
      working: () => { if (!settled) lease() },
      ack: () => { if (!settled) { settle(); record.acked = true } },
      term: () => { if (!settled) { settle(); record.termed = true } },
      nak: (delayMs = 0) => {
        if (settled) return
        settle()
        setTimeout(() => offer(record), delayMs).unref?.()
      },
    })
  }
  const client = async () => ({
    wsconnect: async () => ({ close: async () => {} }),
    jetstream: () => ({
      consumers: {
        get: async stream => ({
          info: async () => ({ config: { ack_wait: ackWaitMs * 1e6 } }),
          consume: async ({ callback }) => {
            const cls = classOf(stream)
            callbacks.set(cls, callback)
            // Bound: what waited for this reader is delivered now.
            for (const record of stored.filter(r => r.cls === cls && !r.deliveryCount)) offer(record)
            return { closed: () => new Promise(() => {}), stop() {} }
          },
        }),
      },
    }),
  })
  function publish({ text, eventIds, cls = 'msg', priority = cls === 'ctl' ? 'urgent' : 'normal' }) {
    const record = {
      cls, seq: ++seq, at: Date.now(), deliveryCount: 0, acked: false, termed: false,
      subject: notifySubject(AGENT, cls),
      data: JSON.stringify({ v: 2, recipient: AGENT, text, priority, unread: 1, event_ids: eventIds }),
    }
    stored.push(record)
    if (callbacks.has(cls)) offer(record)
    return record
  }
  return { client, publish }
}

// The inbox as ensureBrokerInbox makes it, on the stand-in.
async function startInbox(t, broker, { maxFailedDeliveries = Infinity, surface = surfaceBrokerNotice } = {}) {
  const inbox = createBrokerInbox({
    url: 'ws://broker.invalid', agentId: AGENT, surface, loadClient: broker.client,
    heard: () => true, log: () => {}, redeliverAfterFailureMs: 500, maxFailedDeliveries,
  })
  t.after(() => inbox.stop())
  await inbox.start()
  await sleep(50)
  return inbox
}

async function until(predicate, ms = 10_000) {
  for (const deadline = Date.now() + ms; !predicate() && Date.now() < deadline;) await sleep(50)
  return predicate()
}

// --- panes ---------------------------------------------------------------

function tmuxAvailable() {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false }
}
const skipWithoutTmux = tmuxAvailable() ? false : 'tmux not available'

// agy's frame: the transcript, the `>` composer, a rule and the footer. A
// submitted line goes into the transcript with the marker and the footer
// reads `esc to cancel` for a moment, as a turn. With `takes-own`, a line that
// has sat in the composer for 300ms is taken without an Enter from this
// process: the notice leaves the composer by a hand other than ours, which is
// how agy is observed to take a paste mid-turn (it queues it) or how an Enter
// this process cannot attribute lands. With `takes-at-once`, a line is taken
// as it arrives, so the composer is never drawn holding it: the notice left
// the composer before any read of it.
const AGY_PANE = `
const mode = process.argv[2]
const takesOwn = mode === 'takes-own'
process.stdin.setRawMode(true)
const received = []
let buf = ''
let busyUntil = 0
let own = null
function draw() {
  const footer = Date.now() < busyUntil ? 'esc to cancel' : '? for shortcuts'
  const lines = [...received.map(line => '${MARKER}' + line), '', '> ' + buf, '─'.repeat(40), footer]
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'))
}
function submit() {
  if (!buf) return
  received.push(buf)
  buf = ''
  busyUntil = Date.now() + 3000
  draw()
}
process.stdin.on('data', d => {
  for (const ch of d.toString('utf8').replace(/\\x1b\\[20[01]~/g, '')) {
    if (ch === '\\r' || ch === '\\n') submit()
    else buf += ch
  }
  if (mode === 'takes-at-once') submit()
  draw()
  if (takesOwn && buf) { clearTimeout(own); own = setTimeout(submit, 300) }
})
process.stdout.on('resize', draw)
setInterval(draw, 500)
draw()
setTimeout(() => process.exit(0), 120000)
`

function capture(name) {
  return execFileSync('tmux', ['capture-pane', '-p', '-J', '-t', name], { encoding: 'utf8' })
}
const received = name => capture(name).split('\n').filter(line => line.startsWith(MARKER)).map(line => line.slice(MARKER.length).trim())

function startAgyPane(t, name, mode = '') {
  const script = join(mkdtempSync(join(tmpdir(), 'agy-once-pane-')), 'pane.mjs')
  writeFileSync(script, AGY_PANE)
  execFileSync('tmux', ['new-session', '-d', '-x', '200', '-y', '30', '-s', name, 'sh', '-c', `stty -echo; exec ${process.execPath} ${script} ${mode}`])
  t.after(() => { try { execFileSync('tmux', ['kill-session', '-t', name]) } catch {} })
  for (let i = 0; i < 50 && !/^> /m.test(capture(name)); i++) execFileSync('sleep', ['0.1'])
}

const utilLinuxScript = (() => {
  try { return execFileSync('script', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes('util-linux') } catch { return false }
})()

// A client attached through a pseudo-terminal, as the app's terminal view does.
async function attach(t, session) {
  const env = { ...process.env }
  delete env.TMUX
  // util-linux script takes the command with -c; BSD script takes it after the file.
  const command = utilLinuxScript ? `script -q -c 'tmux attach -t ${session}' /dev/null` : `script -q /dev/null tmux attach -t ${session}`
  // At the end of its input `script` sends the pane an EOF (^D), so its
  // input is a pipe from a sleep that outlives the test. A shell pipe, not
  // Node's stdio pipe (a socket), so BSD script reads it as it reads a pipe.
  const client = spawn('sh', ['-c', `sleep 600 | ${command}`], { env, stdio: 'ignore', detached: true })
  t.after(() => { try { process.kill(-client.pid) } catch {} })
  for (let i = 0; i < 50; i++) {
    if (execFileSync('tmux', ['list-clients', '-t', session], { encoding: 'utf8' }).trim()) return
    await sleep(100)
  }
  throw new Error(`no client attached to ${session}`)
}

function harnessEnv(t, harness, session = null) {
  const before = { harness: process.env.FLEET_HARNESS, session: process.env.FLEET_TMUX_SESSION }
  process.env.FLEET_HARNESS = harness
  if (session) process.env.FLEET_TMUX_SESSION = session
  else delete process.env.FLEET_TMUX_SESSION
  __resetTerminalNoticeGateForTest()
  t.after(() => {
    for (const [key, value] of [['FLEET_HARNESS', before.harness], ['FLEET_TMUX_SESSION', before.session]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    __resetTerminalNoticeGateForTest()
  })
}

const notice = id => `📬 Check your inbox(). You have a message from sender-${id}: Cold read of the staging notes`

// --- agy -----------------------------------------------------------------

for (const held of [false, true]) {
  for (const attached of [false, true]) {
    test(`agy: a ${held ? 'held, then bound' : 'live'} notice is typed once (${attached ? 'attached' : 'detached'})`, { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
      const session = `agy-once-${held ? 'h' : 'l'}${attached ? 'a' : 'd'}-${process.pid}`
      startAgyPane(t, session)
      if (attached) await attach(t, session)
      harnessEnv(t, 'agy', session)
      const broker = fakeBroker()
      let record
      if (held) record = broker.publish({ text: notice(1), eventIds: [10705641] })
      await startInbox(t, broker)
      if (!held) record = broker.publish({ text: notice(1), eventIds: [10705641] })
      assert.ok(await until(() => record.acked), 'acknowledged')
      await sleep(1500)
      assert.deepEqual(received(session), [notice(1)])
      assert.equal(record.deliveryCount, 1)
    })
  }
}

// The incident's shape. The notice reaches agy's composer and agy takes it
// without an Enter this process can account for, so the showing ends `retry`.
// It was submitted all the same: offered again before the agent's inbox(), it
// must not be typed a second time (agy would run that copy after the turn,
// after inbox() read the mail). Then inbox() reads it, the pane goes idle, and
// nothing types it again.
for (const held of [true, false]) {
  test(`agy: a ${held ? 'held, then bound' : 'live'} notice agy took on its own is not typed again before or after inbox()`, { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
    const session = `agy-once-own-${held ? 'h' : 'l'}-${process.pid}`
    startAgyPane(t, session, 'takes-own')
    await attach(t, session)
    harnessEnv(t, 'agy', session)
    const broker = fakeBroker()
    let record
    if (held) record = broker.publish({ text: notice(2), eventIds: [10705323] })
    await startInbox(t, broker)
    if (!held) record = broker.publish({ text: notice(2), eventIds: [10705323] })
    await until(() => record.acked || received(session).length > 1, 10_000)
    assert.deepEqual(received(session), [notice(2)], 'typed once before inbox()')
    assert.ok(record.acked, 'acknowledged')
    recordInboxNoticeRead({ eventIds: [10705323] })
    await sleep(4000)
    assert.deepEqual(received(session), [notice(2)], 'not typed again once inbox() has read it and the pane is idle')
  })
}

// The same, when agy takes the notice before its composer is ever read
// holding it: the notice shows on the pane, outside the composer.
for (const held of [true, false]) {
  test(`agy: a ${held ? 'held, then bound' : 'live'} notice agy took before its composer was read is not typed again`, { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
    const session = `agy-once-fast-${held ? 'h' : 'l'}-${process.pid}`
    startAgyPane(t, session, 'takes-at-once')
    await attach(t, session)
    harnessEnv(t, 'agy', session)
    const broker = fakeBroker()
    let record
    if (held) record = broker.publish({ text: notice(8), eventIds: [908] })
    await startInbox(t, broker)
    if (!held) record = broker.publish({ text: notice(8), eventIds: [908] })
    await until(() => record.acked || received(session).length > 1, 20_000)
    assert.deepEqual(received(session), [notice(8)], 'typed once before inbox()')
    assert.ok(record.acked, 'acknowledged')
  })
}

// A paste agy never shows is still not delivered: it is offered again and
// typed then (at-least-once for a notice that truly did not arrive).
// Each showing waits out agy's type and submit windows (about 50s).
test('agy: a notice that never reached the composer is typed again on the next offer', { skip: skipWithoutTmux, timeout: 180_000 }, async t => {
  const session = `agy-once-deaf-${process.pid}`
  // Render an editable, empty AGY composer, then consume input without ever
  // showing it. A missing composer intentionally stays on broker HOLD.
  execFileSync('tmux', ['new-session', '-d', '-s', session, 'sh', '-c', "stty raw -echo; printf '> \\r\\n────────────\\r\\n? for shortcuts'; exec cat >/dev/null"])
  t.after(() => { try { execFileSync('tmux', ['kill-session', '-t', session]) } catch {} })
  await sleep(300)
  harnessEnv(t, 'agy', session)
  const broker = fakeBroker()
  const pastes = []
  const record = broker.publish({ text: notice(3), eventIds: [903] })
  const inbox = createBrokerInbox({
    url: 'ws://broker.invalid', agentId: AGENT, loadClient: broker.client, heard: () => true, log: () => {},
    redeliverAfterFailureMs: 200, maxFailedDeliveries: 2, gaveUp: () => {},
    surface: async (payload, hold, info) => {
      pastes.push(info.deliveryCount)
      return surfaceBrokerNotice(payload, hold, info)
    },
  })
  t.after(() => inbox.stop())
  await inbox.start()
  assert.ok(await until(() => record.termed, 150_000), 'given up after its bounded failures')
  assert.deepEqual(pastes, [1, 2], 'offered and pasted again after the first never appeared')
})

// --- Claude --------------------------------------------------------------

for (const held of [false, true]) {
  test(`claude: a ${held ? 'held, then bound' : 'live'} notice is sent over the channel once`, { timeout: 30_000 }, async t => {
    harnessEnv(t, 'claude')
    const sent = []
    initFleet({ notification: async notification => { sent.push(notification.params.content) } })
    const broker = fakeBroker()
    let record
    if (held) record = broker.publish({ text: notice(4), eventIds: [904] })
    await startInbox(t, broker)
    if (!held) record = broker.publish({ text: notice(4), eventIds: [904] })
    assert.ok(await until(() => record.acked), 'acknowledged')
    await sleep(1000)
    assert.deepEqual(sent, [notice(4)])
    assert.equal(record.deliveryCount, 1)
  })
}

// --- Codex ---------------------------------------------------------------

// Ordinary Codex mail goes through its native queue, which needs a live Codex
// thread; an urgent notice takes the terminal path, which is what is shared
// with agy. A plain `›` composer that submits on Enter. With `takes-own`, a
// line that has sat in the composer for 300ms is taken without an Enter from
// this process, as in agy's pane above. With `deaf`, input never shows in the
// composer; every byte the pane was sent is appended to the file named next.
const CODEX_PANE = `
import { appendFileSync } from 'node:fs'
const [mode, inputLog] = process.argv.slice(2)
process.stdin.setRawMode(true)
const received = []
let buf = ''
let own = null
function submit() {
  if (buf) { received.push(buf); buf = '' }
  draw()
}
function draw() {
  const composer = buf ? '› ' + buf : '› \\x1b[2mAsk Codex to do anything\\x1b[0m'
  const lines = [...received.map(line => '${MARKER}' + line), '', composer, '', '  GPT-6-Astra high · /example/work · Task']
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'))
}
process.stdin.on('data', d => {
  if (mode === 'deaf') { appendFileSync(inputLog, d); return }
  for (const ch of d.toString('utf8')) {
    if (ch === '\\r' || ch === '\\n') { if (buf) { received.push(buf); buf = '' } }
    else buf += ch
  }
  draw()
  if (mode === 'takes-own' && buf) { clearTimeout(own); own = setTimeout(submit, 300) }
})
process.stdout.on('resize', draw)
draw()
setTimeout(() => process.exit(0), 120000)
`

function startCodexPane(t, session, ...args) {
  const script = join(mkdtempSync(join(tmpdir(), 'codex-once-pane-')), 'pane.mjs')
  writeFileSync(script, CODEX_PANE)
  execFileSync('tmux', ['new-session', '-d', '-x', '200', '-y', '30', '-s', session, 'sh', '-c', `stty -echo; exec ${process.execPath} ${script} ${args.join(' ')}`])
  t.after(() => { try { execFileSync('tmux', ['kill-session', '-t', session]) } catch {} })
  for (let i = 0; i < 50 && !/^›/m.test(capture(session)); i++) execFileSync('sleep', ['0.1'])
}

for (const held of [false, true]) {
  test(`codex: a ${held ? 'held, then bound' : 'live'} urgent notice is typed once`, { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
    const session = `codex-once-${held ? 'h' : 'l'}-${process.pid}`
    startCodexPane(t, session)
    harnessEnv(t, 'codex', session)
    const broker = fakeBroker()
    const text = '🚨 Urgent: stop and check your inbox'
    let record
    if (held) record = broker.publish({ text, eventIds: [905], cls: 'ctl' })
    await startInbox(t, broker)
    if (!held) record = broker.publish({ text, eventIds: [905], cls: 'ctl' })
    assert.ok(await until(() => record.acked, 20_000), 'acknowledged')
    await sleep(1500)
    assert.deepEqual(received(session), [text])
    assert.equal(record.deliveryCount, 1)
  })
}

// agy's incident shape on Codex's terminal path. An urgent inbox notice reaches
// the composer and leaves it without an Enter this process can account for, so
// the showing ends `retry`. It was submitted all the same: offered again before
// the agent's inbox(), it must not be typed a second time.
const urgentInboxNotice = id => `🚨 Urgent: Check your inbox(). You have a message from sender-${id}: stop the deploy`

for (const held of [false, true]) {
  for (const attached of [true, false]) {
    test(`codex: a ${held ? 'held, then bound' : 'live'} urgent notice Codex took on its own is not typed again (${attached ? 'attached' : 'detached'})`, { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
      const session = `codex-once-own-${held ? 'h' : 'l'}${attached ? 'a' : 'd'}-${process.pid}`
      startCodexPane(t, session, 'takes-own')
      if (attached) await attach(t, session)
      harnessEnv(t, 'codex', session)
      const broker = fakeBroker()
      const text = urgentInboxNotice(6)
      let record
      if (held) record = broker.publish({ text, eventIds: [906], cls: 'ctl' })
      await startInbox(t, broker)
      if (!held) record = broker.publish({ text, eventIds: [906], cls: 'ctl' })
      await until(() => record.acked || received(session).length > 1, 15_000)
      await sleep(1500)
      assert.deepEqual(received(session), [text], 'typed once before inbox()')
      assert.ok(record.acked, 'acknowledged')
      assert.ok(record.deliveryCount > 1, 'the first showing ended retry and was offered again')
      recordInboxNoticeRead({ eventIds: [906] })
      await sleep(2000)
      assert.deepEqual(received(session), [text], 'not typed again once inbox() has read it')
    })
  }
}

// A Codex notice never seen in the composer is still not delivered: it is
// offered again and typed then.
test('codex: an urgent notice that never reached the composer is typed again on the next offer', { skip: skipWithoutTmux, timeout: 60_000 }, async t => {
  const session = `codex-once-deaf-${process.pid}`
  const inputLog = join(mkdtempSync(join(tmpdir(), 'codex-once-deaf-')), 'input')
  writeFileSync(inputLog, '')
  startCodexPane(t, session, 'deaf', inputLog)
  harnessEnv(t, 'codex', session)
  const broker = fakeBroker()
  const text = urgentInboxNotice(7)
  const record = broker.publish({ text, eventIds: [907], cls: 'ctl' })
  await startInbox(t, broker, { maxFailedDeliveries: 2 })
  assert.ok(await until(() => record.termed, 30_000), 'given up after its bounded failures')
  const typed = readFileSync(inputLog, 'utf8').split(text).length - 1
  assert.equal(typed, 2, 'typed again after the first never appeared')
})

for (const harness of ['agy', 'codex']) {
  test(`${harness}: widening an attached pane with a wrapped chat notice submits the original once`, { skip: skipWithoutTmux, timeout: 30_000 }, async t => {
    const session = `reflow-${harness}-${process.pid}`
    if (harness === 'agy') startAgyPane(t, session)
    else startCodexPane(t, session)
    await attach(t, session)
    harnessEnv(t, harness, session)
    const resize = cols => execFileSync('tmux', ['resize-window', '-t', session, '-x', String(cols), '-y', '30'])
    resize(54)
    const broker = fakeBroker()
    let hold
    await startInbox(t, broker, { surface(payload, state, info) {
      hold = state
      return surfaceBrokerNotice(payload, state, info)
    } })
    // Ordinary Codex reminders go to the native queue. Urgent ones and AGY
    // chat reminders use the terminal notice handler exercised here.
    const text = '📬 Check your inbox(). You have a message from Renée: compare the α and β estimates.'
    const record = broker.publish({ text: text.replace('Renée: compare', 'Renée:\ncompare'), eventIds: [812], cls: harness === 'codex' ? 'ctl' : 'msg' })
    const expected = text.replace('Renée: compare', 'Renée: · compare')
    assert.ok(await until(() => hold?.write.rendered?.includes('\n')), 'the actual notice wrapped in the composer before Enter')
    assert.ok(!hold.write.entered, 'the resize precedes the guarded Enter')
    resize(160)
    assert.ok(await until(() => record.acked), `widened composer was held; transcript submissions: ${received(session).length}, original still on pane: ${capture(session).includes(expected)}`)
    assert.deepEqual(received(session), [expected])
    assert.equal(record.deliveryCount, 1)
  })
}

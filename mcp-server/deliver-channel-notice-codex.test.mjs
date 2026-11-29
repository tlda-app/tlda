// Codex notices: verified submission, whether or not a client is attached,
// and our own parked notice finished instead of held behind (hw7-writer-astra,
// 2026-11-14: a notice whose Enter was lost sat in the composer, and every
// later notice waited behind it as though it were a draft).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { paneAllowsCompletedTurn } from '../agent-runtime/status-classifier.mjs'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'codex-notice-bindings-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'codex-notice-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: codex-notice-test',
  '  values:',
  '    codex-notice-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { deliverChannelNotice, codexComposerText, codexParkedNotice, submitCodexNotice } = await import('./fleet-tools.mjs')

const PANE_MARKER = 'CODEX-PANE-RECEIVED:'
const NOTICE = '📬 Check your inbox(). You have a message from skip: codex channel notice (2 unread)'
const SECOND = '📬 Check your inbox(). You have a message from skip: a second codex notice'

// Captured from codex-cli 0.164.0 on 2026-11-14 (a scratch session): idle with
// a draft, and mid-turn with a draft. Mid-turn, an empty composer keeps the
// idle footer and a nonempty one shows `tab to queue message`.
const IDLE_FOOTER = '  \x1b[38;2;246;226;183mGPT-6-Astra low\x1b[39m · \x1b[38;2;171;223;167m~/work\x1b[39m · \x1b[38;2;235;160;172mRun sleep 40\x1b[39m'
const BUSY_FOOTER = '  \x1b[1mtab\x1b[0m to queue message                                    95% context left'
const pane = (body, footer = IDLE_FOOTER) => ['• Working (7s • esc to interrupt)', '', `\x1b[1m›\x1b[0m ${body}`, '', footer].join('\n')

test('a Codex composer is read mid-turn through its queue footer', () => {
  assert.equal(codexComposerText(pane('📬 Check your inbox(). mid draft', BUSY_FOOTER)), '📬 Check your inbox(). mid draft')
  assert.equal(codexComposerText(pane('\x1b[2mAsk Codex to do anything\x1b[0m')), '')
  assert.equal(codexComposerText(pane('idle draft text')), 'idle draft text')
  assert.equal(codexComposerText(pane('x', '  tab to queue message')), null, 'only the measured footer shape counts')
})

// Captured from Codex 0.170.0: the agent shortcut shares a row with the
// warning badge, or the badge has its own row below the model status.
test('Codex agent shortcuts and warning badges do not hide its composer', () => {
  const warnings = '\x1b[38;2;196;167;103m⚠ 3 warnings\x1b[39m · \x1b[1mf2\x1b[0m to view'
  for (const footer of [
    `${IDLE_FOOTER}\n  ← for agents · ? for shortcuts`,
    `${IDLE_FOOTER}\n  ← for agents · ? for shortcuts          ${warnings}`,
    `${IDLE_FOOTER}\n  ${warnings}`,
    `${BUSY_FOOTER}          ${warnings}`,
    `${BUSY_FOOTER}\n  ${warnings}`,
  ]) {
    assert.equal(codexComposerText(pane(NOTICE, footer)), NOTICE)
    assert.equal(codexComposerText(pane('\x1b[2mAsk Codex to do anything\x1b[0m', footer)), '')
  }
  for (const footer of ['  ⚠ 3 warnings · f2 to view', `${IDLE_FOOTER}\n  unknown control`]) {
    assert.equal(codexComposerText(pane(NOTICE, footer)), null, 'unrecognized chrome remains unknown')
  }
  const footer = `${IDLE_FOOTER}\n  ← for agents · ? for shortcuts          ${warnings}`
  const idle = body => `\x1b[1m›\x1b[0m ${body}\n\n${footer}`
  assert.equal(paneAllowsCompletedTurn('codex', idle('\x1b[2mAsk Codex to do anything\x1b[0m')), true)
  assert.equal(paneAllowsCompletedTurn('codex', idle(NOTICE)), false, 'a real draft is not idle')
  assert.equal(codexComposerText(`${idle(NOTICE)}\nEnter to confirm · Esc to cancel`), null)
})

// Codex 0.170.0 keeps the model row while a mid-turn notice shows its queue
// hint below it, without the older percentage-of-context suffix.
test('a busy Codex model row and queue hint preserve notice submission', async () => {
  const footer = `${IDLE_FOOTER} · Main [default]\n  tab to queue message`
  assert.equal(codexComposerText(pane(NOTICE, footer)), NOTICE)
  assert.equal(paneAllowsCompletedTurn('codex', pane('', footer)), false)
  assert.equal(paneAllowsCompletedTurn('codex', `› \n\n${footer}`), false, 'the busy footer is not idle evidence')
  assert.equal(codexComposerText(pane(NOTICE, 'unknown model\n  tab to queue message')), null)
  assert.equal(codexComposerText(pane(NOTICE, `${footer}\n  unknown control`)), null)
  let body = NOTICE
  let enters = 0
  const state = { text: NOTICE }
  assert.equal(await submitCodexNotice('probe', state, {
    capture: async () => pane(body, body ? footer : IDLE_FOOTER),
    sendEnter: () => { enters++; body = '' },
    pollMs: 5, stillMs: 5, typeTimeoutMs: 200, submitTimeoutMs: 50,
  }), true)
  assert.equal(enters, 1)
})

test('only a notice this process typed, unchanged, is adopted as parked', () => {
  const typed = [NOTICE]
  assert.equal(codexParkedNotice(NOTICE, typed), NOTICE)
  // Screen wrapping inserts a line break and indent; nothing else is allowed.
  assert.equal(codexParkedNotice(NOTICE.replace('skip: codex', 'skip:\n  codex'), typed), NOTICE)
  assert.equal(codexParkedNotice(`${NOTICE} and then he typed`, typed), null)
  assert.equal(codexParkedNotice(`wait ${NOTICE}`, typed), null)
  assert.equal(codexParkedNotice('📬 Check your inbox(). You have a message from skip: something else', typed), null)
  assert.equal(codexParkedNotice('', typed), null)
  assert.equal(codexParkedNotice(null, typed), null)
})

test('a lost Enter is pressed again, and an Enter that never takes fails with the composer', async () => {
  for (const [lose, expected] of [[1, true], [Infinity, /not confirmed submitted after 3 Enters; composer showed "📬/]]) {
    let body = NOTICE
    let enters = 0
    const state = { text: NOTICE }
    const run = submitCodexNotice('probe', state, {
      capture: async () => pane(body, body ? BUSY_FOOTER : IDLE_FOOTER),
      sendEnter: () => { if (++enters > lose) body = '' },
      pollMs: 5, stillMs: 5, typeTimeoutMs: 200, submitTimeoutMs: 50,
    })
    if (expected === true) {
      assert.equal(await run, true)
      assert.equal(enters, 2)
    } else {
      await assert.rejects(run, expected)
      assert.equal(enters, 3)
    }
  }
})

test('a notice that never reaches the composer is retyped, not Entered', async () => {
  const state = { text: NOTICE }
  let enters = 0
  await assert.rejects(submitCodexNotice('probe', state, {
    capture: async () => pane('\x1b[2mAsk Codex to do anything\x1b[0m'),
    sendEnter: () => enters++,
    pollMs: 5, stillMs: 5, typeTimeoutMs: 50,
  }), /never appeared in the composer/)
  assert.equal(enters, 0)
  assert.deepEqual(state, {}, 'cleared, so the retry types it again')
})

for (const seen of [false, true]) test(`an unreadable composer retains a ${seen ? 'previously seen' : 'newly typed'} notice`, async () => {
  const state = { text: NOTICE, ...(seen ? { seen: true, entered: true } : {}) }
  let enters = 0
  await assert.rejects(submitCodexNotice('probe', state, {
    capture: async () => 'unrecognized terminal frame',
    sendEnter: () => enters++,
    pollMs: 1, stillMs: 1, typeTimeoutMs: 5,
  }), /composer/)
  assert.equal(enters, 0)
  assert.equal(state.text, NOTICE, 'an unknown read is not proof that typing failed')
  let body = NOTICE
  assert.equal(await submitCodexNotice('probe', state, {
    capture: async () => pane(body),
    sendEnter: () => { enters++; body = '' },
    pollMs: 1, stillMs: 1, typeTimeoutMs: 100, submitTimeoutMs: 100,
  }), true)
  assert.equal(enters, 1)
})

// A scripted Codex: a `›` composer with Codex's footer, input digested a few
// characters per tick, and an Enter lost while digestion is still under way
// (the hw7-writer-astra failure). Submitted lines are printed above with the
// marker. `busy` draws the mid-turn footer; `deaf` loses every Enter until
// SIGUSR1.
const CODEX_PANE = `
const mode = process.argv[2] || ''
let deaf = mode.includes('deaf')
process.on('SIGUSR1', () => { deaf = false })
process.stdin.setRawMode(true)
const received = []
let buf = ''
let shown = 0
function draw() {
  const body = buf.slice(0, shown)
  const footer = body && mode.includes('busy')
    ? '  tab to queue message                                    95% context left'
    : '  GPT-6-Astra high · /example/work · Task'
  // Codex wraps its own composer, continuing under a two-space indent.
  const width = (process.stdout.columns || 80) - 4
  const rows = []
  for (let i = 0; i < body.length || !rows.length; i += width) rows.push(body.slice(i, i + width))
  const composer = body ? rows.map((row, i) => (i ? '  ' : '\\x1b[1m›\\x1b[0m ') + row) : ['\\x1b[1m›\\x1b[0m \\x1b[2mAsk Codex to do anything\\x1b[0m']
  const lines = [...received.map(line => '${PANE_MARKER}' + line), '', ...composer, '', footer]
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'))
}
process.stdin.on('data', d => {
  for (const ch of d.toString('utf8')) {
    if (ch === '\\r' || ch === '\\n') {
      if (deaf || shown < buf.length || !buf) continue
      received.push(buf)
      buf = ''
      shown = 0
    } else buf += ch
  }
  draw()
})
setInterval(() => {
  if (shown < buf.length) { shown = Math.min(buf.length, shown + 6); draw() }
}, 100)
process.stdout.on('resize', draw)
draw()
setTimeout(() => process.exit(0), 120000)
`

function tmuxAvailable() {
  try {
    execFileSync('tmux', ['-V'], { timeout: 5000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const skipWithoutTmux = tmuxAvailable() ? false : 'tmux not available'

function capture(name) {
  return execFileSync('tmux', ['capture-pane', '-p', '-t', name], { timeout: 5000, encoding: 'utf8' })
}

function startCodexPane(name, mode = '') {
  const script = join(mkdtempSync(join(tmpdir(), 'codex-pane-')), 'pane.mjs')
  writeFileSync(script, CODEX_PANE)
  execFileSync('tmux', ['new-session', '-d', '-x', '200', '-y', '30', '-s', name, 'sh', '-c', `stty -echo; exec ${process.execPath} ${script} ${mode}`], { timeout: 5000 })
  for (let i = 0; i < 50 && !/^›/m.test(capture(name)); i++) execFileSync('sleep', ['0.1'])
  return execFileSync('tmux', ['display', '-p', '-t', name, '#{pane_pid}'], { encoding: 'utf8' }).trim()
}

function killPane(name) {
  try {
    execFileSync('tmux', ['kill-session', '-t', name], { timeout: 5000 })
  } catch {
    // Best-effort cleanup: the pane script exits on its own after 120s.
  }
}

// Joined, because an attached 80-column client wraps the received lines.
const received = name => execFileSync('tmux', ['capture-pane', '-p', '-J', '-t', name], { timeout: 5000, encoding: 'utf8' }).split('\n').filter(line => line.startsWith(PANE_MARKER)).map(line => line.slice(PANE_MARKER.length).trim())

async function withEnv(session, fn) {
  const previousHarness = process.env.FLEET_HARNESS
  const previousSession = process.env.FLEET_TMUX_SESSION
  process.env.FLEET_HARNESS = 'codex'
  process.env.FLEET_TMUX_SESSION = session
  try {
    return await fn()
  } finally {
    if (previousHarness === undefined) delete process.env.FLEET_HARNESS
    else process.env.FLEET_HARNESS = previousHarness
    if (previousSession === undefined) delete process.env.FLEET_TMUX_SESSION
    else process.env.FLEET_TMUX_SESSION = previousSession
  }
}

// A client attached through a pseudo-terminal, as `tlda agent attach` or the
// app's terminal view attaches.
async function attach(session) {
  const env = { ...process.env }
  delete env.TMUX // tmux refuses to attach from inside another client
  const client = spawn('script', ['-q', '/dev/null', 'tmux', 'attach', '-t', session], { env, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) {
    if (execFileSync('tmux', ['list-clients', '-t', session], { encoding: 'utf8' }).trim()) return client
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  client.kill()
  throw new Error(`no client attached to ${session}`)
}

test('the pane loses a blind 400ms Enter (positive control for the fixture)', { skip: skipWithoutTmux }, async () => {
  const session = `codex-notice-blind-${process.pid}`
  startCodexPane(session)
  try {
    execFileSync('tmux', ['send-keys', '-t', session, '--', NOTICE], { timeout: 5000 })
    execFileSync('sleep', ['0.4'])
    execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { timeout: 5000 })
    execFileSync('sleep', ['2.5'])
    assert.deepEqual(received(session), [])
    assert.match(capture(session), /^› 📬 Check your inbox\(\)/m, 'the notice sits unsubmitted, as on hw7-writer-astra')
  } finally {
    killPane(session)
  }
})

test('a detached notice is submitted into a slowly digesting pane', { skip: skipWithoutTmux }, async () => {
  const session = `codex-notice-slow-${process.pid}`
  startCodexPane(session)
  try {
    await withEnv(session, async () => {
      assert.equal(await deliverChannelNotice(NOTICE, { event_type: 'chat' }, {}), true)
    })
    assert.deepEqual(received(session), [NOTICE])
  } finally {
    killPane(session)
  }
})

// Detached delivery does not wait for the composer, but never submits a
// notice on top of a person's draft: Enter would send their words too. It is
// reported undelivered and the draft is left exactly as it was.
test('a detached notice is never submitted on top of a draft already in the composer', { skip: skipWithoutTmux }, async () => {
  const session = `codex-notice-draft-${process.pid}`
  const draft = 'please wait for me, I am still writing'
  startCodexPane(session)
  try {
    execFileSync('tmux', ['send-keys', '-t', session, '--', draft], { timeout: 5000 })
    for (let i = 0; i < 50 && !capture(session).includes(draft); i++) execFileSync('sleep', ['0.1'])
    assert.ok(capture(session).includes(draft), 'the draft is in the composer before the notice arrives')
    await withEnv(session, async () => {
      assert.equal(await deliverChannelNotice(NOTICE, { event_type: 'chat' }, {}), false, 'reported undelivered')
    })
    assert.deepEqual(received(session), [], 'nothing was submitted')
    assert.match(capture(session), new RegExp(`^› ${draft}\\s*$`, 'm'), 'the draft is exactly as it was')
  } finally {
    killPane(session)
  }
})

test('a detached notice is submitted mid-turn', { skip: skipWithoutTmux }, async () => {
  const session = `codex-notice-busy-${process.pid}`
  startCodexPane(session, 'busy')
  try {
    await withEnv(session, async () => {
      assert.equal(await deliverChannelNotice(NOTICE, { event_type: 'chat' }, {}), true)
    })
    assert.deepEqual(received(session), [NOTICE])
  } finally {
    killPane(session)
  }
})

test('an attached notice is submitted mid-turn into an empty composer', { skip: skipWithoutTmux }, async () => {
  const session = `codex-notice-attached-busy-${process.pid}`
  startCodexPane(session, 'busy')
  const client = await attach(session)
  try {
    await withEnv(session, async () => {
      assert.equal(await deliverChannelNotice(NOTICE, { event_type: 'chat' }, {}), true)
    })
    assert.deepEqual(received(session), [NOTICE])
  } finally {
    client.kill()
    killPane(session)
  }
})

// The failure on hw7-writer-astra: a notice this process typed is parked in
// the composer, then a client attaches. The next notice must not wait behind
// it; the parked one is submitted, then the new one, each exactly once.
for (const attached of [false, true]) {
  test(`a parked notice of ours is finished, not held behind (${attached ? 'attached' : 'detached'})`, { skip: skipWithoutTmux }, async () => {
    const session = `codex-notice-parked-${attached ? 'a' : 'd'}-${process.pid}`
    const pid = startCodexPane(session, 'deaf')
    let client = null
    try {
      await withEnv(session, async () => {
        const first = {}
        await assert.rejects(deliverChannelNotice(NOTICE, { event_type: 'chat' }, first), /not confirmed submitted after 3 Enters/)
        assert.match(capture(session), /^› 📬 Check your inbox\(\)/m)
        process.kill(Number(pid), 'SIGUSR1')
        if (attached) client = await attach(session)
        // A fresh broker delivery: the first one's write state is gone, as
        // when the broker gave up on it or this is a different message.
        const second = {}
        assert.equal(await deliverChannelNotice(SECOND, { event_type: 'chat' }, second), 'hold', 'the parked notice is submitted first')
        assert.deepEqual(received(session), [NOTICE])
        assert.equal(await deliverChannelNotice(SECOND, { event_type: 'chat' }, second), true)
      })
      assert.deepEqual(received(session), [NOTICE, SECOND])
    } finally {
      client?.kill()
      killPane(session)
    }
  })
}

test('an attached human draft, even one around our notice, is never submitted', { skip: skipWithoutTmux }, async () => {
  for (const draft of ['half a sentence he is still wri', `${NOTICE} and then he typed`]) {
    const session = `codex-notice-draft-${process.pid}`
    startCodexPane(session)
    const client = await attach(session)
    try {
      execFileSync('tmux', ['send-keys', '-t', session, '--', draft], { timeout: 5000 })
      for (let i = 0; i < 80 && !capture(session).includes(draft.slice(-12)); i++) execFileSync('sleep', ['0.1'])
      await withEnv(session, async () => {
        assert.equal(await deliverChannelNotice(SECOND, { event_type: 'chat' }, {}), 'hold')
      })
      execFileSync('sleep', ['0.5'])
      assert.deepEqual(received(session), [])
      assert.ok(capture(session).includes(draft.slice(-12)), 'the draft is left as typed')
      assert.ok(!capture(session).includes('a second codex notice'), 'nothing was typed into it')
    } finally {
      client.kill()
      killPane(session)
    }
  }
})

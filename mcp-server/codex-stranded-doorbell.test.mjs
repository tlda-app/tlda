// An interrupted Codex turn leaves its queued `📬 Check your inbox().` doorbell
// in Codex's queue: Codex pops queued input when a turn completes, not when one
// is interrupted. The queue dedup then read that stranded doorbell as pending
// and skipped every later notice, so an interrupted agent received none
// (codex-submit-probe, 2026-12-05). An idle pane sends the notice to the typed
// path instead; a mid-turn pane keeps the dedup.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'

const root = mkdtempSync(join(tmpdir(), 'codex-stranded-doorbell-'))
const threadId = '11111111-2222-4333-8444-555555555555'
Object.assign(process.env, {
  FLEET_ID: 'fleet:stranded-doorbell-test', FLEET_HARNESS: 'codex',
  TLDA_PANE_INPUT_DIR: join(root, 'locks'), TLDA_CONFIG_DIR: root, TLDA_ENV: 'stranded-doorbell-test',
  CODEX_THREAD_ID: threadId, CODEX_HOME: root,
  PATH: `${root}/bin:${process.env.PATH}`, STRANDED_TEST_ROOT: root,
})
execFileSync('mkdir', ['-p', join(root, 'bin')])
writeFileSync(join(root, 'daemon.yaml'), 'environments:\n  default: stranded-doorbell-test\n  values:\n    stranded-doorbell-test:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
// `codex queue` would only add a second doorbell behind the stranded one.
writeFileSync(join(root, 'bin', 'codex'), `#!${process.execPath}
require('node:fs').appendFileSync(process.env.STRANDED_TEST_ROOT + '/codex-calls', JSON.stringify(process.argv.slice(2)) + '\\n')
console.log('Queued message aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee for thread ${threadId}.')
`, { mode: 0o755 })

const db = new Database(join(root, 'queue_1.sqlite'))
db.exec('CREATE TABLE queued_items (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, queue_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)')
db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, ?, ?, ?)').run('01a244c3-7629-7791-8d71-6319c2e61a3c', threadId,
  JSON.stringify({ UserInput: { content: [{ type: 'text', text: '📬 Check your inbox().', text_elements: [] }] } }), 1, 1000, 1000)
db.close()

const { deliverChannelNotice, __resetTerminalNoticeGateForTest, __setFleetTransportForTest } = await import('./fleet-tools.mjs')
__setFleetTransportForTest({ ephemeral: async () => ({ count: 1 }) })

const MARKER = 'CODEX-PANE-RECEIVED:'
const NOTICE = '📬 Check your inbox(). You have a message from app-pm: after the interrupt'

// A scripted Codex 0.170 pane. `interrupted`: the turn was stopped and the
// composer is empty, as on codex-submit-probe. `busy`: mid-turn. Submitted
// lines are printed above with a marker.
const CODEX_PANE = `
const mode = process.argv[2]
process.stdin.setRawMode(true)
const received = []
let buf = ''
function draw() {
  const status = mode === 'busy' ? ['• Working (7s • esc to interrupt)', '']
    : mode === 'background' ? ['■ Conversation interrupted - use /feedback if something went wrong', '\\x1b[2m  1 background terminal running · /ps to view · /stop to close\\x1b[0m']
    : ['■ Conversation interrupted - use /feedback if something went wrong', '']
  const composer = buf ? '\\x1b[1m›\\x1b[0m ' + buf : '\\x1b[1m›\\x1b[0m \\x1b[2mAsk Codex to do anything\\x1b[0m'
  const lines = [...received.map(line => '${MARKER}' + line), ...status, composer, '', '  GPT-6.2-Sol low · /example/work · Run sleep command', '  ← for agents · ? for shortcuts']
  process.stdout.write('\\x1b[2J\\x1b[H' + lines.join('\\r\\n'))
}
process.stdin.on('data', d => {
  for (const ch of d.toString('utf8')) {
    if (ch === '\\r' || ch === '\\n') { if (buf) { received.push(buf); buf = '' } }
    else buf += ch
  }
  draw()
})
draw()
setTimeout(() => process.exit(0), 120000)
`

function tmuxAvailable() {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false }
}
const skip = tmuxAvailable() ? false : 'tmux not available'
const sessions = []
after(() => {
  for (const s of sessions) {
    try { execFileSync('tmux', ['kill-session', '-t', s], { stdio: 'ignore' }) } catch { /* already gone */ }
  }
  rmSync(root, { recursive: true, force: true })
})

function startPane(mode) {
  const session = `codex-stranded-${mode}-${process.pid}`
  sessions.push(session)
  const script = join(root, `pane-${mode}.mjs`)
  writeFileSync(script, CODEX_PANE)
  execFileSync('tmux', ['new-session', '-d', '-x', '160', '-y', '30', '-s', session, 'sh', '-c', `stty -echo; exec ${process.execPath} ${script} ${mode}`])
  for (let i = 0; i < 50 && !/^›/m.test(execFileSync('tmux', ['capture-pane', '-p', '-t', session], { encoding: 'utf8' })); i++) execFileSync('sleep', ['0.1'])
  return session
}
const received = session => execFileSync('tmux', ['capture-pane', '-p', '-J', '-t', session], { encoding: 'utf8' })
  .split('\n').filter(line => line.startsWith(MARKER)).map(line => line.slice(MARKER.length).trim())
const codexCalls = () => { try { return readFileSync(join(root, 'codex-calls'), 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }

test('a notice to an interrupted, idle Codex is typed past the stranded doorbell', { skip }, async () => {
  __resetTerminalNoticeGateForTest()
  const session = startPane('interrupted')
  process.env.FLEET_TMUX_SESSION = session
  assert.equal(await deliverChannelNotice(NOTICE, { fromBroker: true, priority: 'normal', unread: 1, eventIds: [501] }), true)
  assert.deepEqual(received(session), [NOTICE])
  assert.deepEqual(codexCalls(), [], 'no second doorbell is queued behind the stranded one')
})

// codex-stranded-probe, 2026-12-05: the interrupted turn left its `sleep` in a
// background terminal, and Codex drew that status row between the
// interruption and the composer.
test('a notice to an interrupted Codex with a background terminal running is typed', { skip }, async () => {
  __resetTerminalNoticeGateForTest()
  const session = startPane('background')
  process.env.FLEET_TMUX_SESSION = session
  assert.equal(await deliverChannelNotice(NOTICE, { fromBroker: true, priority: 'normal', unread: 1, eventIds: [503] }), true)
  assert.deepEqual(received(session), [NOTICE])
  assert.deepEqual(codexCalls(), [])
})

// The control: mid-turn, Codex will pop the queued doorbell when the turn
// completes, so the dedup still holds and nothing is typed.
test('a notice to a Codex mid-turn still rides the queued doorbell', { skip }, async () => {
  __resetTerminalNoticeGateForTest()
  const session = startPane('busy')
  process.env.FLEET_TMUX_SESSION = session
  assert.equal(await deliverChannelNotice(NOTICE, { fromBroker: true, priority: 'normal', unread: 1, eventIds: [502] }), true)
  assert.deepEqual(received(session), [])
  assert.deepEqual(codexCalls(), [])
})

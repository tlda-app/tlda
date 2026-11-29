// A notice delivered to a detached agy pane is not held for the composer (Skip,
// chat#10379712: the simple behaviour while detached). It must still never be
// submitted on top of text already in the composer: Enter sent that text too,
// a person's words without their action. Ordinary inbox mail is already held;
// this covers the rest of what the broker delivers: urgent notices, zero-unread
// notices and notices that are not doorbells.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'agy-detached-draft-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'agy-detached-draft-test'
process.env.TLDA_PANE_INPUT_DIR = join(CONFIG_DIR_FIXTURE, 'pane-input')
// Every tmux this process and the module under test runs talks to a private
// server, never the one the fleet lives on.
process.env.TMUX_TMPDIR = mkdtempSync(join(tmpdir(), 'agy-detached-draft-tmux-'))
delete process.env.TMUX
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: agy-detached-draft-test',
  '  values:',
  '    agy-detached-draft-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { deliverChannelNotice } = await import('./fleet-tools.mjs')

// An agy composer under its rule, recording what Enter submits.
const MARKER = 'AGY-SUBMITTED:'
const PANE = draft => `
const RULE = '${'─'.repeat(64)}'
let draft = ${JSON.stringify(draft)}
const submitted = []
const frame = () => {
  process.stdout.write('\\x1b[2J\\x1b[H')
  const lines = ['● Done.']
  for (const text of submitted) lines.push('> ' + text, '${MARKER}' + text)
  lines.push(RULE, '> ' + draft, RULE, '                                    auto · Gemini 4 Neon · low')
  process.stdout.write(lines.join('\\r\\n'))
}
process.stdin.setRawMode(true)
process.stdin.on('data', data => {
  for (const ch of data.toString('utf8').replace(/\\x1b\\[20[01]~/g, '')) {
    if (ch === '\\r' || ch === '\\n') { if (draft) { submitted.push(draft); draft = '' } }
    else if (ch === '\\x15') draft = ''
    else draft += ch
  }
  frame()
})
frame()
setTimeout(() => {}, 60000)
`

function tmuxAvailable() {
  try { execFileSync('tmux', ['-V'], { timeout: 5000, stdio: 'ignore' }); return true } catch { return false }
}
const skipWithoutTmux = tmuxAvailable() ? false : 'tmux not available'

const capture = name => execFileSync('tmux', ['capture-pane', '-p', '-t', name], { timeout: 5000, encoding: 'utf8' })
const killPane = name => { try { execFileSync('tmux', ['kill-session', '-t', name], { timeout: 5000 }) } catch { /* already gone */ } }

let panes = 0
function startPane(draft) {
  const name = `agy-detached-${process.pid}-${++panes}`
  const script = join(CONFIG_DIR_FIXTURE, `${name}.cjs`)
  writeFileSync(script, PANE(draft))
  execFileSync('tmux', ['new-session', '-d', '-x', '100', '-y', '30', '-s', name, process.execPath, script], { timeout: 5000 })
  const composer = `> ${draft}`.replace(/\s+/g, '')
  let pane = ''
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; execFileSync('sleep', ['0.05'])) {
    pane = capture(name)
    if (pane.split('\n').some(line => line.replace(/\s+/g, '') === composer)) return name
  }
  killPane(name)
  throw new Error(`the test pane ${name} did not draw its composer holding ${JSON.stringify(draft)} within 10 s; it showed:\n${pane}`)
}

async function withAgy(session, fn) {
  const previous = [process.env.FLEET_HARNESS, process.env.FLEET_TMUX_SESSION]
  process.env.FLEET_HARNESS = 'agy'
  process.env.FLEET_TMUX_SESSION = session
  try { return await fn() } finally {
    if (previous[0] === undefined) delete process.env.FLEET_HARNESS; else process.env.FLEET_HARNESS = previous[0]
    if (previous[1] === undefined) delete process.env.FLEET_TMUX_SESSION; else process.env.FLEET_TMUX_SESSION = previous[1]
  }
}

const submittedLines = pane => pane.split('\n').filter(line => line.startsWith(MARKER))
const DRAFT = 'please stop and wait for me'
// What the broker delivers that is not ordinary inbox mail, and so is not held.
const NOTICES = [
  ['an urgent doorbell', '📬 Check your inbox(). You have a message from skip: urgent', { event_type: 'notification', eventIds: [201], fromBroker: true, unread: 1, priority: 'urgent' }],
  ['a zero-unread doorbell', '📬 Check your inbox(). A message was sent on your behalf.', { event_type: 'notification', eventIds: [202], fromBroker: true, unread: 0 }],
  ['a notice that is not a doorbell', 'Build 1a2b3c4 — chapter-one', { event_type: 'notification', eventIds: [203], fromBroker: true }],
]

test('a notice to a detached agy pane is never submitted with a draft already in the composer', { skip: skipWithoutTmux }, async () => {
  for (const [label, text, meta] of NOTICES) {
    const session = startPane(DRAFT)
    try {
      const result = await withAgy(session, () => deliverChannelNotice(text, meta))
      const pane = capture(session)
      assert.deepEqual(submittedLines(pane), [], `${label}: nothing was submitted\n${pane}`)
      assert.ok(pane.split('\n').some(line => line.replace(/\s+/g, '') === `>${DRAFT}`.replace(/\s+/g, '')),
        `${label}: the draft is in the composer exactly as it was\n${pane}`)
      assert.equal(result, false, `${label}: reported undelivered, not delivered`)
    } finally {
      killPane(session)
    }
  }
})

test('a notice to a detached agy pane with an empty composer is still delivered at once', { skip: skipWithoutTmux }, async () => {
  for (const [label, text, meta] of NOTICES) {
    const session = startPane('')
    try {
      const result = await withAgy(session, () => deliverChannelNotice(text, meta))
      const pane = capture(session)
      assert.deepEqual(submittedLines(pane), [`${MARKER}${text}`], `${label}\n${pane}`)
      assert.equal(result, true, label)
    } finally {
      killPane(session)
    }
  }
})

// The private server exists only if a pane was started; anything else is a real failure.
test.after(() => {
  try { execFileSync('tmux', ['kill-server'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }) } catch (error) {
    if (!/no server running|error connecting/.test(String(error.stderr || error.message))) throw error
  }
})

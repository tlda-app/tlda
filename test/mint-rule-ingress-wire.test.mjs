// The mint rule at ingress (server/lib/mint-rule.mjs): a paper agent's chat,
// delegate or task-append to an agent it did not mint is refused unless it
// names Skip's instruction by chat id. Boots a real server on a temp projects
// dir and speaks the WS frames the MCP sends. The names are the ones from the
// night it was asked for: idio-mgr-fable sent idio-s72-neon instructions six
// times after being told not to.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { FleetStore } from '../server/lib/fleet-store.mjs'

const OWNER = 'mintruleowner'
const SKIP = `fleet:${OWNER}`
const PAPER = 'idiosyncratic-randomization'
const SENDER = 'fleet:idio-mgr-fable'
const MINTER = 'fleet:idio-mgr-neon-ii'
const NOT_MINTED = 'fleet:idio-s72-neon'
const OWN = 'fleet:idio-s7-sentences-carbon'
const CHIEF = 'fleet:chief-review-fable'
const DELEGATOR = 'fleet:math-guidance-fable'
const WROTE_FIRST = 'fleet:math-guidance-opus'
const BOT = 'fleet:grammar'
const DECK_AGENT = 'fleet:deck-writer'
// Minted by the sender before the server recorded minters, on a daemon that is not connected.
const UNRECORDED = 'fleet:idio-s73-ref-carbon'

const REFUSAL = [
  "⚠ Not sent: idio-s72-neon is Skip's agent. You didn't mint it.",
  'Message it only on his instruction: send again with on: chat#<id>,',
  'naming his message that tells you to.',
].join('\n')

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

// The server child's output, kept so a boot failure can carry it. `closed`
// settles once the child has exited and its pipes have drained.
function watchServer(child) {
  const watch = { stdout: '', stderr: '', exit: null }
  child.stdout.on('data', chunk => { watch.stdout += chunk })
  child.stderr.on('data', chunk => { watch.stderr += chunk })
  watch.closed = new Promise(resolve => {
    child.once('error', error => { watch.stderr += `\n[spawn error] ${error.stack || error}` })
    child.once('close', (code, signal) => { watch.exit = { code, signal }; resolve() })
  })
  return watch
}

const STDERR_TAIL_LINES = 40
function stderrTail(watch) {
  const lines = watch.stderr.trimEnd().split('\n')
  return lines.slice(-STDERR_TAIL_LINES).join('\n') || '(empty)'
}

async function waitForServer(watch, port) {
  const deadline = Date.now() + 90_000
  while (!watch.stdout.includes('Unified server running')) {
    if (watch.exit) {
      throw new Error(`server child on port ${port} exited before it was ready (code ${watch.exit.code}, signal ${watch.exit.signal}); last ${STDERR_TAIL_LINES} stderr lines:\n${stderrTail(watch)}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`server child on port ${port} printed no "Unified server running" within 90s; last ${STDERR_TAIL_LINES} stderr lines:\n${stderrTail(watch)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function openSocket(url) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return ws
}

function sendFrame(ws, payload, timeoutMs = 20_000) {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error(`no ${payload.type} reply within ${timeoutMs}ms`))
    }, timeoutMs)
    const onMessage = raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(message)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, ...payload }))
  })
}

const sendChat = (ws, payload) => sendFrame(ws, { type: 'chat', _tempId: randomUUID(), ...payload })

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

test('a paper agent reaches an agent it did not mint only on Skip\'s instruction', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-mint-rule-'))
  const configDir = join(root, 'config')
  const projects = join(root, 'projects')
  writeFile(join(configDir, 'daemon.yaml'), [
    'environments:',
    '  default: mint-rule-test',
    '  values:',
    '    mint-rule-test:',
    '      database: http://127.0.0.1:1',
    '      store: http://127.0.0.1:1',
    '      licenseKey: ""',
    '',
  ].join('\n'))
  writeFile(join(configDir, 'server.yaml'), '# no chatLinters key\n')
  writeFile(join(projects, PAPER, 'project.json'), JSON.stringify({
    name: PAPER, title: PAPER, mainFile: 'revision/manuscript.tex', format: 'svg',
    documentRoots: [{ path: 'revision/manuscript.tex', format: 'svg' }],
  }))
  writeFile(join(projects, PAPER, 'source', 'revision', 'manuscript.tex'), '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n')
  writeFile(join(projects, 'lecture-deck', 'project.json'), JSON.stringify({
    name: 'lecture-deck', title: 'lecture-deck', mainFile: 'deck.qmd', format: 'html',
  }))
  writeFile(join(projects, 'lecture-deck', 'source', 'deck.qmd'), '# Deck\n')

  const dbPath = join(root, 'fleet.sqlite')
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = '2026-11-24T00:00:00.000Z'
  const paperLabels = [`project:${PAPER}`]
  for (const [id, extra] of [
    [SKIP, { human: true }],
    [SENDER, { labels: paperLabels, metadata: { minted_by: MINTER } }],
    [MINTER, { labels: paperLabels }],
    [NOT_MINTED, { labels: paperLabels, metadata: { minted_by: MINTER } }],
    [OWN, { labels: paperLabels, metadata: { minted_by: SENDER } }],
    [CHIEF, { labels: ['chief', 'project:ops'] }],
    [DELEGATOR, { labels: ['project:guidance'] }],
    [WROTE_FIRST, { labels: ['project:guidance'] }],
    [BOT, { metadata: { kind: 'bot' } }],
    [DECK_AGENT, { labels: ['project:lecture-deck'] }],
    [UNRECORDED, { labels: paperLabels }],
  ]) {
    await seed.upsertAgent({
      id, friendly_name: id.slice('fleet:'.length), labels: extra.labels || [], registered_at: stamp, last_seen: stamp,
      dead: false, human: !!extra.human, metadata: extra.metadata || {},
    })
  }
  seed.setAgentDaemonRoute(UNRECORDED, 'mini:testing')
  seed.upsertTask({ id: 'task-from-guidance', agent: SENDER, description: 'Orientation blocks', message: 'brief', delegated_by: DELEGATOR, delegated_at: stamp, status: 'pending' })
  seed.upsertTask({ id: 'task-of-s72', agent: NOT_MINTED, description: 'S7.2', message: 'brief', delegated_by: SKIP, delegated_at: stamp, status: 'pending' })
  seed.close()

  const shimPath = join(root, 'setpriority-eacces-shim.cjs')
  writeFileSync(shimPath, `
const os = require('node:os')
const originalSetPriority = os.setPriority
os.setPriority = (...args) => {
  try { return originalSetPriority.apply(os, args) } catch (error) {
    if (error?.info?.code === 'EACCES' || /EACCES/.test(error?.message || '')) return
    throw error
  }
}
`)
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port),
      PROJECTS_DIR: projects, TLDA_FLEET_DB: dbPath, TLDA_USER: OWNER,
      // Plain ws://: a machine with a local mkcert pair would otherwise serve TLS.
      TLDA_TLS_CERT: join(root, 'no-cert.pem'), TLDA_TLS_KEY: join(root, 'no-key.pem'),
      TLDA_TLS_CERT_TAILNET: join(root, 'no-cert.pem'), TLDA_TLS_KEY_TAILNET: join(root, 'no-key.pem'),
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'mint-rule-test', TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      NODE_OPTIONS: [`--require=${shimPath}`, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const watch = watchServer(child)

  let ws
  let failure = null
  try {
    await waitForServer(watch, port)
    ws = await openSocket(`ws://127.0.0.1:${port}/ws/fleet`)
    const accepted = async (to, message = 'Use the cleaner wording.', from = SENDER) => {
      const reply = await sendChat(ws, { message, to, from })
      assert.ok(reply.result?.ok, `expected ${from} → ${to} accepted, got ${JSON.stringify(reply)}`)
      return reply.result
    }

    await t.test('a paper agent\'s chat to an agent it did not mint is refused with the exact text', async () => {
      const refused = await sendChat(ws, { message: 'Leave S7.2 to me and stop editing it.', to: NOT_MINTED, from: SENDER })
      assert.equal(refused.error, REFUSAL)
    })

    await t.test('a group send that reaches one such agent is refused', async () => {
      const refused = await sendChat(ws, { message: 'Status?', to: `${OWN} | ${NOT_MINTED}`, from: SENDER })
      assert.equal(refused.error, REFUSAL)
    })

    await t.test('each allowed recipient passes', async () => {
      await accepted(SKIP)
      await accepted(OWN)
      await accepted(MINTER)
      await accepted(DELEGATOR)
      await accepted(CHIEF)
      await accepted(BOT)
    })

    await t.test('a reply to an agent that wrote first passes; before it wrote, refused', async () => {
      const before = await sendChat(ws, { message: 'Here is S8.', to: WROTE_FIRST, from: SENDER })
      assert.match(before.error || '', /math-guidance-opus is Skip's agent/)
      await accepted(SENDER, 'Does S8 have its orientation block?', WROTE_FIRST)
      await accepted(WROTE_FIRST, 'Here is S8.')
    })

    await t.test('a minter its daemon cannot report is not assumed: refused, and promptly', async () => {
      const started = Date.now()
      const refused = await sendChat(ws, { message: 'Status?', to: UNRECORDED, from: SENDER })
      assert.match(refused.error || '', /idio-s73-ref-carbon is Skip's agent/)
      assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`)
    })

    await t.test('an agent outside a paper is not checked', async () => {
      await accepted(NOT_MINTED, 'A question about the deck.', DECK_AGENT)
    })

    await t.test('Skip\'s instruction named by chat id lets it through, and the copy says so', async () => {
      const instruction = await accepted(SENDER, 'Tell idio-s72-neon to stop on S7.2.', SKIP)
      const id = instruction.event_ids[0]
      const sent = await accepted(NOT_MINTED, `Skip says stop on S7.2.\non: chat#${id}`)
      const read = await sendFrame(ws, { type: 'event-by-id', event_id: sent.event_ids[0] })
      assert.ok(read.result?.event?.text?.startsWith(`on Skip's instruction (chat#${id})\n\n`), JSON.stringify(read.result?.event?.text))
    })

    await t.test('naming a message that is not his is refused', async () => {
      const own = await accepted(OWN, 'Draft S7.3.')
      const id = own.event_ids[0]
      const refused = await sendChat(ws, { message: `Stop on S7.2.\non: chat#${id}`, to: NOT_MINTED, from: SENDER })
      assert.equal(refused.error, `⚠ Not sent: chat#${id} is from idio-mgr-fable, not from Skip.`)
    })

    await t.test('delegate and task-append to an agent it did not mint are refused the same way', async () => {
      const delegated = await sendFrame(ws, { type: 'delegate', from: SENDER, agent: NOT_MINTED, description: 'Rewrite S7.2', message: 'Rewrite S7.2.' })
      assert.equal(delegated.error, REFUSAL)
      const appended = await sendFrame(ws, { type: 'task-append', from: SENDER, task_id: 'task-of-s72', message: 'Also fix the lemma.' })
      assert.equal(appended.error, REFUSAL)
      const own = await sendFrame(ws, { type: 'delegate', from: SENDER, agent: OWN, description: 'Draft S7.3', message: 'Draft S7.3.' })
      assert.ok(own.result?.ok, JSON.stringify(own))
    })
  } catch (error) {
    failure = error
  }
  // The child must be gone before its temp dir is removed.
  ws?.close()
  if (!watch.exit) child.kill('SIGKILL')
  await watch.closed
  rmSync(root, { recursive: true, force: true })
  if (failure) throw failure
})

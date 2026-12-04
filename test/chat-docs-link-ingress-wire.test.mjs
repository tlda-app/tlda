// docs-link at chat ingress: an agent's `/docs/<project>/...` link must reach a
// built page or a source place. Boots a real server on a temp projects dir and
// speaks the WS `chat`/`amend` frames the MCP sends. The links are the ones
// agents sent Skip on 2026-11-23 after 22:00Z, fragments and all, recreated in
// a temp project laid out like the real one (a LaTeX paper whose appendix pages
// have no `.html`, and a notes outline that never reached the project).
import '../server/lib/test-support/wire-env.mjs'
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

const SENDER = 'fleet:docs-link-sender'
const DEAD_RECIPIENT = 'fleet:docs-link-dead-end'
const HUMAN_SENDER = 'fleet:docs-link-human'
const PAPER = 'idiosyncratic-randomization'

const REFUSED_LINK = `/docs/${PAPER}/revision/notes/outline-S8-S9.html`
const APPENDIX_LINKS = [
  'appendix_b.html#L1282',
  'appendix_bias_sharpness.html#L1',
  'appendix_e.html#L109', 'appendix_e.html#L124', 'appendix_e.html#L126', 'appendix_e.html#L127',
  'appendix_e.html#L133', 'appendix_e.html#L140', 'appendix_e.html#L142', 'appendix_e.html#L143',
  'appendix_e.html#L145', 'appendix_e.html#L174', 'appendix_e.html#L181', 'appendix_e.html#L2',
  'appendix_e.html#L22', 'appendix_e.html#L26', 'appendix_e.html#L33', 'appendix_e.html#L34',
  'appendix_e.html#L35', 'appendix_e.html#L37', 'appendix_e.html#L4', 'appendix_e.html#L5',
  'appendix_e.html#L51', 'appendix_e.html#L99',
  'appendix_fixedT.html#L1',
].map(page => `/docs/${PAPER}/revision/appendix_folder/${page}`)

const REAL_BODY = `Minimal outlines are in [outline-S8-S9.md](${REFUSED_LINK}), catching bare-label errors.`
const FIX = "no page is built for it; write the file's path relative to your working directory and it uploads"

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

test('chat ingress refuses an agent /docs link that reaches no page or place, and nothing else', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-chat-docs-link-'))
  const configDir = join(root, 'config')
  const projects = join(root, 'projects')
  writeFile(join(configDir, 'daemon.yaml'), [
    'environments:',
    '  default: chat-docs-link-test',
    '  values:',
    '    chat-docs-link-test:',
    '      database: http://127.0.0.1:1',
    '      store: http://127.0.0.1:1',
    '      licenseKey: ""',
    '',
  ].join('\n'))
  writeFile(join(configDir, 'server.yaml'), '# no chatLinters key: docs-link needs none\n')

  // The paper: LaTeX, so its appendix pages are never `.html`; its notes
  // outline never reached the project.
  writeFile(join(projects, PAPER, 'project.json'), JSON.stringify({
    name: PAPER, title: PAPER, mainFile: 'revision/manuscript.tex', format: 'svg',
    documentRoots: [{ path: 'revision/manuscript.tex', format: 'svg' }],
    targets: [{ texBase: 'manuscript', mainFile: 'revision/manuscript.tex', pages: 1 }],
  }))
  writeFile(join(projects, PAPER, 'source', 'revision', 'manuscript.tex'), '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n')
  for (const name of ['appendix_b', 'appendix_e', 'appendix_bias_sharpness', 'appendix_fixedT']) {
    writeFile(join(projects, PAPER, 'source', 'revision', 'appendix_folder', `${name}.tex`), `\\section{${name}}\n`)
  }
  writeFile(join(projects, PAPER, 'output', 'manuscript-page-1.svg'), '<svg/>')
  // A built page and a lazily rendered Markdown page, in a Markdown project.
  writeFile(join(projects, 'notes-book', 'project.json'), JSON.stringify({
    name: 'notes-book', title: 'notes-book', mainFile: 'index.md', format: 'markdown',
  }))
  writeFile(join(projects, 'notes-book', 'source', 'index.md'), '# Notes\n')
  writeFile(join(projects, 'notes-book', 'source', 'notes', 'lazy.md'), '# Lazy\n\nRendered on request.\n')
  writeFile(join(projects, 'notes-book', 'output', 'notes', 'built.html'), '<html><body>built</body></html>')

  const dbPath = join(root, 'fleet.sqlite')
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = '2026-11-24T00:00:00.000Z'
  for (const [id, human, dead] of [[SENDER, false, false], [DEAD_RECIPIENT, false, true], [HUMAN_SENDER, true, false]]) {
    await seed.upsertAgent({ id, friendly_name: id.slice('fleet:'.length), labels: [], registered_at: stamp, last_seen: stamp, dead, human })
  }
  seed.close()

  // Test-only boot shim, as in chat-linters-ingress-wire: some shells deny
  // os.setPriority (EACCES), which fleet-search-client treats as fatal.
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
      PROJECTS_DIR: projects, TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'chat-docs-link-test', TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      // Plain HTTP whatever certificate the host holds (as 2154586a0): these paths never exist.
      TLDA_TLS_CERT: join(configDir, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(configDir, 'no-tls', 'key.pem'),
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
    const accepted = []
    const accept = async (message, from = SENDER) => {
      const reply = await sendChat(ws, { message, to: DEAD_RECIPIENT, from })
      assert.ok(reply.result?.ok, `expected acceptance of ${JSON.stringify(message)}, got ${JSON.stringify(reply)}`)
      accepted.push({ message, reply })
      return reply
    }

    await t.test('the real outline link is refused, verbatim', async () => {
      // 1. The real refused link, exactly as the agent wrote it, refused verbatim.
      const refused = await sendChat(ws, { message: REAL_BODY, to: DEAD_RECIPIENT, from: SENDER })
      assert.equal(refused.error, `\`${REFUSED_LINK}\` in project ${PAPER}: ${FIX}`)
    })

    await t.test('every real appendix line link is accepted', async () => {
      // 2. Every real appendix link, with its fragment, is accepted: a LaTeX page
      // has no .html, and each names a line of a source file the project holds.
      await accept(APPENDIX_LINKS.map((href, i) => `[${i}](${href})`).join(' '))
    })

    await t.test('built and lazy pages accepted; unbuilt page and missing source line refused', async () => {
      // 3. Built and lazily rendered pages are accepted; an unbuilt one, and a
      // line of a source file the project lacks, are refused -- all links listed.
      await accept('[built](/docs/notes-book/notes/built.html) and [lazy](/docs/notes-book/notes/lazy.html#intro) and [app](/docs/notes-book/app/notes/built.html)')
      const two = await sendChat(ws, {
        message: '[gone](/docs/notes-book/notes/gone.html) [line](/docs/idiosyncratic-randomization/revision/appendix_folder/appendix_z.html#L3)',
        to: DEAD_RECIPIENT, from: SENDER,
      })
      assert.equal(two.error, [
        `\`/docs/notes-book/notes/gone.html\` in project notes-book: ${FIX}`,
        `\`/docs/${PAPER}/revision/appendix_folder/appendix_z.html#L3\` in project ${PAPER}: ${FIX}`,
      ].join('\n'))
    })

    await t.test('other routes, external URLs, quoted code and local paths are not checked', async () => {
      // 4. Never refused: other routes, external URLs, quoted code, and a local
      // path the server cannot see (local paths are the sender's MCP's to check).
      await accept(`[ws](/?project=${PAPER}) [ext](https://example.com${REFUSED_LINK}) \`${REFUSED_LINK}\` /no/such/dir/on-the-server/report.md`)
    })

    await t.test('a human sender is not checked', async () => {
      // 5. A human sender is not checked.
      await accept(REAL_BODY, HUMAN_SENDER)
    })

    await t.test('an amend is not checked', async () => {
      // 6. An amend fixing the link is allowed -- and an amend is never checked.
      const original = accepted[0].reply.result.event_ids[0]
      const amend = await sendFrame(ws, { type: 'amend', from: SENDER, event_id: original, message: `${REAL_BODY} (amended)` })
      assert.ok(amend.result?.ok ?? amend.ok, `expected amend acceptance, got ${JSON.stringify(amend)}`)
    })

    await t.test('refused sends stored nothing', async () => {
      // 7. Refused sends stored nothing.
      const burst = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no history burst')), 20_000)
        ws.on('message', raw => {
          let message
          try { message = JSON.parse(raw.toString()) } catch { return }
          if (message.event !== 'filter-events' || message.data?.subId !== 'docs-link-history') return
          clearTimeout(timer)
          resolve(message.data.events || [])
        })
      })
      ws.send(JSON.stringify({ type: 'subscribe-filter', subId: 'docs-link-history', filter: [[['from', SENDER]]], window: 50 }))
      const chats = (await burst).filter(event => event.type === 'chat')
      assert.deepEqual(chats.map(event => event.text).sort(), accepted.filter(a => !a.message.startsWith('Minimal')).map(a => a.message).sort())
    })
  } catch (error) {
    failure = error
  }
  // Teardown: the child must be gone before its temp dir is removed (a live
  // server still writes there, and rmSync then fails ENOTEMPTY). A teardown
  // failure never replaces the test's own failure; it is appended to it.
  const teardownErrors = []
  try { ws?.close() } catch (error) { teardownErrors.push(error) }
  if (!watch.exit) child.kill('SIGKILL')
  await watch.closed
  try { rmSync(root, { recursive: true, force: true }) } catch (error) { teardownErrors.push(error) }
  if (failure) {
    if (teardownErrors.length) {
      failure.message += `\n[teardown also failed, secondary] ${teardownErrors.map(error => error.message).join('; ')}`
    }
    throw failure
  }
  if (teardownErrors.length) throw teardownErrors[0]
})

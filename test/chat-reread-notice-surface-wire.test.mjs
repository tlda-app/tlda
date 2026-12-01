// Real MCP chat surface against a booted test server: the actual `chat` tool
// handler speaks the real WS transport to a temp server. The recipient is a
// dead agent, so accepted sends are stored with a not-delivered receipt and
// wake nobody — this never touches the live fleet.
//
// daemon.yaml is re-read from disk on every getRereadNotice() call, so the
// suite rewrites the one sandbox file between sends to cover the default text,
// custom text, the off switch, the surface gate, and the malformed-config
// reason — all through the real handler (docs/spec/reread-notice.md).
import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const SENDER = 'fleet:reread-surface-sender'
const DEAD_RECIPIENT = 'fleet:reread-surface-dead-end'
const ENV_NAME = 'chat-reread-notice-test'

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

const root = mkdtempSync(join(tmpdir(), 'tlda-chat-reread-surface-'))
const configDir = join(root, 'config')
mkdirSync(configDir, { recursive: true })
const port = await unusedPort()
const daemonYamlPath = join(configDir, 'daemon.yaml')

function writeDaemonYaml(rereadBlock = '') {
  writeFileSync(daemonYamlPath, [
    'environments:',
    `  default: ${ENV_NAME}`,
    '  values:',
    `    ${ENV_NAME}:`,
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
    rereadBlock,
  ].join('\n'))
}
writeDaemonYaml()
writeFileSync(join(configDir, 'server.yaml'), [
  'buildMaxConcurrency: 2',
  '',
].join('\n'))

const dbPath = join(root, 'fleet.sqlite')
// Identity, fleet URL, and config dir are read at module scope, so the env
// must be set before the first project import.
process.env.FLEET_ID = SENDER
process.env.FLEET_HARNESS = 'claude'
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = ENV_NAME
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
{
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = '2026-09-28T06:00:00.000Z'
  await seed.upsertAgent({
    id: SENDER, friendly_name: 'reread-surface-sender', labels: [],
    registered_at: stamp, last_seen: stamp, dead: false, human: false,
  })
  await seed.upsertAgent({
    id: DEAD_RECIPIENT, friendly_name: 'reread-surface-dead-end', labels: [],
    registered_at: stamp, last_seen: stamp, dead: true, human: false,
  })
  seed.close()
}

const { DEFAULT_REREAD_NOTICE_TEXT } = await import('../shared/config.mjs')
const { handleFleetTool, initFleet, __closeFleetChannelForTest } = await import('../mcp-server/fleet-tools.mjs')

function toolText(result) {
  return result?.content?.map(part => part.text || '').join('\n') || ''
}

function assertSent(result) {
  assert.equal(result.isError || false, false, `expected a sent message, got ${toolText(result)}`)
  assert.match(toolText(result), /Message queued/)
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() > deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('MCP chat carries the reread notice, configured and off', async () => {
  // Test-only boot shim, copied from activity-operation-idempotency-wire.
  const shimPath = join(root, 'setpriority-eacces-shim.cjs')
  writeFileSync(shimPath, `
const os = require('node:os')
const originalSetPriority = os.setPriority
os.setPriority = (...args) => {
  try {
    return originalSetPriority.apply(os, args)
  } catch (error) {
    if (error?.info?.code === 'EACCES' || /EACCES/.test(error?.message || '')) return
    throw error
  }
}
`)

  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port),
      PROJECTS_DIR: join(root, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, TLDA_DEV_SERVER: '1',
      TLDA_TLS_CERT: join(root, 'no-cert.pem'), TLDA_TLS_KEY: join(root, 'no-key.pem'),
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      NODE_OPTIONS: [`--require=${shimPath}`, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    await waitForServer(child)
    initFleet({ notification: async () => {} })

    // 1. Default config (`DEFAULT_REREAD_NOTICE_SURFACES = ['edit']`) keeps clean chat quiet.
    const defaultQuiet = await handleFleetTool('chat', {
      message: 'reread probe default quiet',
      to: DEAD_RECIPIENT,
    })
    assertSent(defaultQuiet)
    assert.ok(!toolText(defaultQuiet).includes('Reread check:'), `default chat should not print Reread check: ${toolText(defaultQuiet)}`)

    // 1b. Opting chat in (`surfaces: [chat, edit]`) returns the default text with a usable amend id.
    writeDaemonYaml('rereadNotice:\n  surfaces: [chat, edit]\n')
    const plain = await handleFleetTool('chat', {
      message: 'reread probe one',
      to: DEAD_RECIPIENT,
    })
    assertSent(plain)
    assert.match(toolText(plain), /Reread check:/)
    assert.ok(toolText(plain).includes(DEFAULT_REREAD_NOTICE_TEXT), 'default text missing from chat result')
    const amendId = Number(toolText(plain).match(/message id (\d+)/)?.[1])
    assert.ok(Number.isSafeInteger(amendId), `no amend id in chat result: ${toolText(plain)}`)

    // 2. The amend id edits in place — and the notice fires on the amend too when chat is enabled.
    const amended = await handleFleetTool('chat', {
      amend_id: amendId,
      message: 'reread probe one, amended',
    })
    assert.equal(amended.isError || false, false, `amend failed: ${toolText(amended)}`)
    assert.match(toolText(amended), new RegExp(`Amended message ${amendId} in place`))
    assert.ok(toolText(amended).includes(DEFAULT_REREAD_NOTICE_TEXT), 'notice missing from amend result')

    // 3. A send that trips render validity shows BOTH, render warning above.
    // The tripper is an unclosed fence — deterministic, macro-independent.
    // (Backticked math does NOT trip it: proseOnly strips code spans, pinned
    // by chat-render-check-code-spans.test.mjs.)
    const fenced = await handleFleetTool('chat', {
      message: 'reread probe fence:\n```\nfoo',
      to: DEAD_RECIPIENT,
    })
    assertSent(fenced)
    assert.match(toolText(fenced), /Unclosed code fence/, 'positive control did not trip render validity')
    assert.ok(toolText(fenced).includes(DEFAULT_REREAD_NOTICE_TEXT), 'notice missing from render-warning send')
    assert.ok(
      toolText(fenced).indexOf('Unclosed code fence') < toolText(fenced).indexOf('Reread check:'),
      'render warning must stay above the unconditional notice',
    )

    // 4a. Custom text replaces the default; {amend} expands to the live call.
    writeDaemonYaml('rereadNotice:\n  surfaces: [chat]\n  text: "CUSTOM NOTICE {amend} done"\n')
    const custom = await handleFleetTool('chat', {
      message: 'reread probe custom',
      to: DEAD_RECIPIENT,
    })
    assertSent(custom)
    const customId = Number(toolText(custom).match(/message id (\d+)/)?.[1])
    assert.ok(toolText(custom).includes('CUSTOM NOTICE'), 'custom text missing from chat result')
    assert.ok(!toolText(custom).includes(DEFAULT_REREAD_NOTICE_TEXT), 'default text leaked into custom send')
    assert.ok(!toolText(custom).includes('{amend}'), 'placeholder printed literally instead of expanding')
    assert.ok(
      toolText(custom).includes(`chat({ amend_id: ${customId}, message: "…" })`),
      `placeholder did not expand to the live amend call: ${toolText(custom)}`,
    )

    // 4b. Empty text removes the section entirely even when chat surface is enabled.
    writeDaemonYaml('rereadNotice:\n  surfaces: [chat]\n  text: ""\n')
    const off = await handleFleetTool('chat', {
      message: 'reread probe off',
      to: DEAD_RECIPIENT,
    })
    assertSent(off)
    assert.ok(!toolText(off).includes('Reread check:'), `notice present with text off: ${toolText(off)}`)

    // 4c. A surface gate of [edit] silences the chat surface.
    writeDaemonYaml('rereadNotice:\n  surfaces: [edit]\n')
    const gated = await handleFleetTool('chat', {
      message: 'reread probe gated',
      to: DEAD_RECIPIENT,
    })
    assertSent(gated)
    assert.ok(!toolText(gated).includes('Reread check:'), `notice present with chat gated off: ${toolText(gated)}`)

    // 4d. A malformed block degrades to a visible reason, never a broken send.
    writeDaemonYaml('rereadNotice:\n  text: 5\n')
    const broken = await handleFleetTool('chat', {
      message: 'reread probe broken config',
      to: DEAD_RECIPIENT,
    })
    assertSent(broken)
    assert.ok(
      toolText(broken).includes('reread notice disabled: daemon.yaml: rereadNotice.text must be a string, got number'),
      `malformed config did not produce its reason: ${toolText(broken)}`,
    )

    // The rewrite cycle ends where it started: default config leaves chat quiet.
    writeDaemonYaml()
    const restored = await handleFleetTool('chat', {
      message: 'reread probe restored',
      to: DEAD_RECIPIENT,
    })
    assertSent(restored)
    assert.ok(!toolText(restored).includes('Reread check:'), 'default config should keep chat quiet after restore')
  } finally {
    // Close the MCP-side channel before killing the server: its reconnect
    // loop would otherwise keep this process alive forever after shutdown.
    __closeFleetChannelForTest()
    child.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  }
})

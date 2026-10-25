/**
 * The kickoff goes into a real Claude's composer, and only the kickoff, in the
 * two panes a wake on the Mini met on 2026-10-25.
 *
 * Drives the REAL Claude Code CLI in tmux with the REAL injectClaudePrompt and
 * the MCP readiness gate; the model is a stand-in Messages API that records
 * the user text of each turn.
 *
 * - A resumed session whose last reply says "Working" and "Thinking". The
 *   injector read those words anywhere in the pane as a running turn and never
 *   typed: `prompt-not-seen` at 60s, then the runtime was stopped.
 * - A composer holding `1` and two newlines, left by a dev-channels dismissal
 *   that landed after the dialog closed. The box grew to three rows, `❯` fell
 *   out of the five lines the injector read, and it never typed either.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { injectClaudePrompt } from './tmux.mjs'
import { loginPrompt } from './harness/claude.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const has = (command, args) => { try { execFileSync(command, args, { stdio: 'ignore' }); return true } catch { return false } }
const skip = !has('claude', ['--version']) ? 'claude CLI not installed' : (!has('tmux', ['-V']) ? 'tmux not installed' : false)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`

async function realClaude(t, name) {
  const root = mkdtempSync(join(tmpdir(), `claude-kickoff-${name}-`))
  const work = join(root, 'work')
  const configDir = join(root, 'claude-config')
  for (const dir of [work, configDir, join(root, 'home')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [work]: { hasTrustDialogAccepted: true } } }))
  const apiLog = join(root, 'api.log')
  const socket = `kickoff-${name}-${process.pid}`
  const api = spawn(process.execPath, [join(HERE, 'testdata', 'stand-in-messages-api.mjs')], {
    env: { ...process.env, STAND_IN_API_LOG: apiLog, STAND_IN_REPLY: 'Working on it. Thinking it over, all done.' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
  t.after(() => {
    api.kill()
    try { tmux('kill-server') } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const port = await new Promise((resolve, reject) => {
    api.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim())))
    api.once('exit', (code) => reject(new Error(`stand-in API exited ${code} before listening`)))
  })
  const readyFile = join(root, 'mcp-ready', 'session.json')
  const mcpConfig = JSON.stringify({ mcpServers: { slowtlda: { type: 'stdio', command: process.execPath, args: [join(HERE, 'testdata', 'slow-mcp.mjs')], env: { SLOW_MCP_DELAY_MS: '3000', FLEET_MCP_READY_FILE: readyFile } } } })
  const env = {
    HOME: join(root, 'home'), PATH: process.env.PATH, TERM: 'xterm-256color', CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  const start = (session, args) => tmux('new-session', '-d', '-s', session, '-x', '120', '-y', '40',
    `cd ${sq(work)} && env -i ${Object.entries(env).map(([key, value]) => `${key}=${sq(value)}`).join(' ')} claude ${args} --model claude-sonnet-4-5`)
  const turns = () => (existsSync(apiLog) ? readFileSync(apiLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  const kickoff = async (session) => {
    const report = {}
    const delivered = await injectClaudePrompt(session, loginPrompt(), { tmuxSocket: socket, timeoutMs: 60_000, mcpReadyFile: readyFile, report })
    const pane = () => tmux('capture-pane', '-p', '-t', `=${session}:`)
    assert.equal(delivered, true, `kickoff not delivered (stage ${report.stage}); pane:\n${pane()}`)
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      // Claude also sends a tool-less side request; the agent's turn is the one offered tools.
      const turn = turns().find((entry) => entry.asksLogin && entry.toolCount > 0)
      if (turn) return turn
      await sleep(250)
    }
    assert.fail(`no turn carrying the kickoff reached the stand-in API; pane:\n${pane()}`)
  }
  return { tmux, start, kickoff, mcpConfig }
}

test('a resumed Claude whose last reply says Working and Thinking gets the kickoff', { skip, timeout: 150_000 }, async (t) => {
  const claude = await realClaude(t, 'resumed')
  const sessionId = randomUUID()
  claude.start('first', `--session-id ${sessionId}`)
  await sleep(4000)
  claude.tmux('send-keys', '-t', '=first:', '-l', 'say hello')
  await sleep(300)
  claude.tmux('send-keys', '-t', '=first:', 'Enter')
  await sleep(6000)
  assert.match(claude.tmux('capture-pane', '-p', '-t', '=first:'), /Working on it\. Thinking it over/)
  claude.tmux('kill-session', '-t', '=first')
  claude.start('agent', `--resume ${sessionId} --mcp-config ${sq(claude.mcpConfig)}`)
  const turn = await claude.kickoff('agent')
  assert.equal(turn.userText, loginPrompt())
  assert.equal(turn.offersSlowTools, true)
})

test('a composer holding a stray 1 and two newlines is cleared and gets only the kickoff', { skip, timeout: 150_000 }, async (t) => {
  const claude = await realClaude(t, 'stray')
  claude.start('agent', `--mcp-config ${sq(claude.mcpConfig)}`)
  await sleep(2500)
  for (const key of ['1', 'C-j', 'C-j']) {
    claude.tmux('send-keys', '-t', '=agent:', key)
    await sleep(300)
  }
  const turn = await claude.kickoff('agent')
  assert.equal(turn.userText, loginPrompt())
  assert.equal(turn.offersSlowTools, true)
})

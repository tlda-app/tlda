/**
 * A woken Claude's kickoff runs with its tlda tools even when the MCP is slow
 * to connect.
 *
 * Drives the REAL Claude Code CLI in tmux with the REAL injectClaudePrompt.
 * The model is a stand-in Messages API that records whether each turn was
 * offered the MCP's tools; the MCP is a stand-in that is slow to answer
 * initialize and records the tool listing through shared/mcp-ready.mjs as the
 * real one does.
 *
 * On the Mini the injector typed at the first idle prompt, right after
 * dismissing the development-channels dialog, and the tlda MCP connected 2-6s
 * later. Claude shows that dialog only to subscription logins, so here the
 * injector's dialog step waits out its 8s no-dialog grace before typing; the
 * MCP takes 20s, which puts the kickoff ahead of the tools the same way.
 *
 * Without the wait the first turn is sent without the tools: the second test
 * is that counterfactual, and shows the first one can fail.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { injectClaudePrompt } from './tmux.mjs'
import { loginPrompt } from './harness/claude.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const has = (command, args) => { try { execFileSync(command, args, { stdio: 'ignore' }); return true } catch { return false } }
const skip = !has('claude', ['--version']) ? 'claude CLI not installed' : (!has('tmux', ['-V']) ? 'tmux not installed' : false)

async function firstKickoffTurn(t, { waitForTools }) {
  const root = mkdtempSync(join(tmpdir(), 'claude-kickoff-slow-mcp-'))
  const work = join(root, 'work')
  const configDir = join(root, 'claude-config')
  for (const dir of [work, configDir, join(root, 'home')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [work]: { hasTrustDialogAccepted: true } } }))
  const apiLog = join(root, 'api.log')
  const readyFile = join(root, 'mcp-ready', 'session.json')
  const socket = `kickoff-slow-mcp-${process.pid}-${waitForTools ? 'wait' : 'nowait'}`
  const session = 'agent'

  const api = spawn(process.execPath, [join(HERE, 'testdata', 'stand-in-messages-api.mjs')], { env: { ...process.env, STAND_IN_API_LOG: apiLog }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => {
    api.kill()
    try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' }) } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const port = await new Promise((resolve, reject) => {
    api.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim())))
    api.once('exit', (code) => reject(new Error(`stand-in API exited ${code} before listening`)))
  })

  const mcpConfig = JSON.stringify({ mcpServers: { slowtlda: { type: 'stdio', command: process.execPath, args: [join(HERE, 'testdata', 'slow-mcp.mjs')], env: { SLOW_MCP_DELAY_MS: '20000', FLEET_MCP_READY_FILE: readyFile } } } })
  const sq = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
  const env = {
    HOME: join(root, 'home'), PATH: process.env.PATH, TERM: 'xterm-256color', CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: 'stand-in', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  const command = `cd ${sq(work)} && env -i ${Object.entries(env).map(([key, value]) => `${key}=${sq(value)}`).join(' ')} claude --mcp-config ${sq(mcpConfig)} --model claude-sonnet-4-5`
  const started = Date.now()
  execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', session, '-x', '200', '-y', '50', command], { env: { ...process.env, TMUX: '' } })

  const delivered = await injectClaudePrompt(session, loginPrompt(), { tmuxSocket: socket, timeoutMs: 60_000, mcpReadyFile: waitForTools ? readyFile : null })
  const typedAt = Date.now()
  assert.equal(delivered, true, 'the kickoff left the composer')
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const turns = existsSync(apiLog) ? readFileSync(apiLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
    // Claude also sends a tool-less side request carrying the prompt; the
    // agent's turn is the one offered tools.
    const kickoff = turns.find((turn) => turn.asksLogin && turn.toolCount > 0)
    if (kickoff) return { kickoff, toolsListed: existsSync(readyFile), started, typedAt, listedAt: existsSync(readyFile) ? Date.parse(JSON.parse(readFileSync(readyFile, 'utf8')).listedAt) : null }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  const pane = execFileSync('tmux', ['-L', socket, 'capture-pane', '-p', '-t', session], { encoding: 'utf8' })
  assert.fail(`no request carrying the kickoff reached the stand-in API within 30s of delivery; pane:\n${pane}`)
}

test('a kickoff typed once the MCP has listed its tools runs with them', { skip, timeout: 120_000 }, async (t) => {
  const { kickoff } = await firstKickoffTurn(t, { waitForTools: true })
  assert.equal(kickoff.offersSlowTools, true, `the kickoff turn was offered the slow MCP's tools: ${JSON.stringify(kickoff)}`)
  assert.equal(kickoff.saysUnavailable, false, `the kickoff turn was not told a server is unavailable: ${JSON.stringify(kickoff)}`)
})

test('counterfactual: a kickoff typed at the first idle prompt runs without them', { skip, timeout: 120_000 }, async (t) => {
  const { kickoff, toolsListed, ...times } = await firstKickoffTurn(t, { waitForTools: false })
  assert.equal(kickoff.offersSlowTools, false, `the race reproduces with a 20s MCP: ${JSON.stringify(kickoff)} (tools listed by then: ${toolsListed}; ms from launch: ${JSON.stringify({ typed: times.typedAt - times.started, listed: times.listedAt && times.listedAt - times.started })})`)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ENFORCED_HARNESSES,
  classifyTool,
  decide,
  isEnforcedHarness,
  modeFilePath,
  normalizeHookToolCall,
  readMode,
} from '../shared/agent-mode.mjs'
import {
  ensureModesForLiveAgents,
  rebuildModeFiles,
  writeModeFile,
} from '../agent-launch/agent-mode-file.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { createLocalAgentLedger } from '../agent-launch/local-agent-ledger.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOOK_PATH = path.join(REPO_ROOT, 'bin', 'agent-mode-hook.mjs')

function runModeHook(payload, envOverrides = {}) {
  const stdout = execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
    timeout: 5000,
  })
  return JSON.parse(stdout.trim())
}

test('ENFORCED_HARNESSES covers claude, codex, muse, and agy while leaving goose unenforced', () => {
  assert.deepEqual(ENFORCED_HARNESSES, ['claude', 'codex', 'muse', 'agy'])
  for (const h of ['claude', 'codex', 'muse', 'agy', 'AGY', 'Muse']) {
    assert.equal(isEnforcedHarness(h), true, `${h} should be enforced`)
  }
  for (const h of ['goose', 'bot', '', null, undefined]) {
    assert.equal(isEnforcedHarness(h), false, `${String(h)} should not be enforced`)
  }
})

test('4-harness native read, write, shell, subagent, and MCP tools classify and decide accurately', () => {
  // Agy native read/write/shell tools
  for (const tool of ['read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'read_resource', 'list_resources']) {
    assert.equal(classifyTool(tool).class, 'read', `${tool} -> read`)
    assert.equal(decide({ mode: 'talk', toolName: tool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'look', toolName: tool, toolInput: {} }).allow, true)
    assert.equal(decide({ mode: 'write', toolName: tool, toolInput: {} }).allow, true)
  }
  for (const tool of ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'search_web']) {
    assert.equal(classifyTool(tool).class, 'write', `${tool} -> write`)
    assert.equal(decide({ mode: 'talk', toolName: tool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'look', toolName: tool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'write', toolName: tool, toolInput: {} }).allow, true)
  }

  // Agy run_command uses CommandLine
  assert.equal(decide({ mode: 'talk', toolName: 'run_command', toolInput: { CommandLine: 'git status' } }).allow, false)
  assert.equal(decide({ mode: 'look', toolName: 'run_command', toolInput: { CommandLine: 'git status --short' } }).allow, true)
  assert.equal(decide({ mode: 'look', toolName: 'run_command', toolInput: { CommandLine: 'git commit -m "nope"' } }).allow, false)
  assert.equal(decide({ mode: 'write', toolName: 'run_command', toolInput: { CommandLine: 'git commit -m "ok"' } }).allow, true)

  // Codex / Muse native tools
  for (const tool of ['read_skill', 'skill', 'glob', 'grep', 'ls', 'update_plan', 'write_todos']) {
    assert.equal(classifyTool(tool).class, 'read', `${tool} -> read`)
    assert.equal(decide({ mode: 'talk', toolName: tool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'look', toolName: tool, toolInput: {} }).allow, true)
  }
  for (const tool of ['apply_patch', 'write_stdin', 'web_search', 'fetch']) {
    assert.equal(classifyTool(tool).class, 'write', `${tool} -> write`)
    assert.equal(decide({ mode: 'look', toolName: tool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'write', toolName: tool, toolInput: {} }).allow, true)
  }
  assert.equal(decide({ mode: 'look', toolName: 'exec_command', toolInput: { cmd: 'git status --short' } }).allow, true)
  assert.equal(decide({ mode: 'look', toolName: 'exec_command', toolInput: { cmd: 'touch illegal.txt' } }).allow, false)
  for (const sub of ['invoke_subagent', 'define_subagent', 'spawn_agent', 'task', 'run_workflow', 'swarm']) {
    assert.equal(classifyTool(sub).class, 'write', `${sub} -> write`)
    assert.equal(decide({ mode: 'look', toolName: sub, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'write', toolName: sub, toolInput: {} }).allow, true)
  }

  // Newly cataloged MCP mutating tools + view(overview) in Look
  for (const mutTool of ['mcp__tlda__rehearse', 'mcp__tlda__attend', 'mcp__tlda__cloud_launch']) {
    assert.equal(classifyTool(mutTool).class, 'write', `${mutTool} -> write`)
    assert.equal(decide({ mode: 'talk', toolName: mutTool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'look', toolName: mutTool, toolInput: {} }).allow, false)
    assert.equal(decide({ mode: 'write', toolName: mutTool, toolInput: {} }).allow, true)
  }
  assert.equal(decide({ mode: 'talk', toolName: 'mcp__tlda__view', toolInput: { overview: true } }).allow, false)
  assert.equal(decide({ mode: 'look', toolName: 'mcp__tlda__view', toolInput: { overview: true } }).allow, true)
  assert.equal(decide({ mode: 'look', toolName: 'mcp__tlda__view', toolInput: { outline: true } }).allow, true)
  assert.equal(decide({ mode: 'look', toolName: 'mcp__tlda__view', toolInput: { project: 'qtm285' } }).allow, false)

  // Agy call_mcp_tool & eager mcp_<server>_<tool> unwrapping (both Agy toolCall and Claude tool_name shapes)
  const unwrapped = normalizeHookToolCall({
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'tlda',
        ToolName: 'chat',
        Arguments: { to: 'fleet:skip', message: 'hi' },
      },
    },
  })
  assert.equal(unwrapped.toolName, 'mcp__tlda__chat')
  assert.equal(decide({ mode: 'talk', toolName: unwrapped.toolName, toolInput: unwrapped.toolInput }).allow, true)

  const unwrappedMut = normalizeHookToolCall({
    tool_name: 'call_mcp_tool',
    tool_input: {
      ServerName: 'tlda',
      ToolName: 'note',
      Arguments: { text: 'mutates canvas' },
    },
  })
  assert.equal(unwrappedMut.toolName, 'mcp__tlda__note')
  assert.equal(decide({ mode: 'look', toolName: unwrappedMut.toolName, toolInput: unwrappedMut.toolInput }).allow, false)

  const eager = normalizeHookToolCall({ toolCall: { name: 'mcp_tlda_inbox', args: {} } })
  assert.equal(eager.toolName, 'mcp__tlda__inbox')
  assert.equal(decide({ mode: 'talk', toolName: eager.toolName, toolInput: eager.toolInput }).allow, true)
})

test('bin/agent-mode-hook.mjs enforces Talk, Look, and Write contracts across claude, codex, muse, and agy', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-hook-4h-'))
  try {
    const envBase = { HOME: fakeHome }
    const setMode = (id, mode) => writeModeFile({ id, mode, setBy: 'test', revision: 1, env: envBase })

    // 1. Agy contract: { decision: 'allow' | 'deny', reason } with both Agy `toolCall` and standard `tool_name` stdin
    setMode('fleet:agy-1', 'talk')
    const agyDenyRead = runModeHook(
      { conversationId: 'conv-1', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } },
      { HOME: fakeHome, FLEET_ID: 'fleet:agy-1', FLEET_HARNESS: 'agy' },
    )
    assert.equal(agyDenyRead.decision, 'deny')
    assert.match(agyDenyRead.reason, /Let's talk/)

    const agyAllowChat = runModeHook(
      {
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'tlda', ToolName: 'chat', Arguments: { to: 'fleet:skip', message: 'hello' } },
        },
      },
      { HOME: fakeHome, FLEET_ID: 'fleet:agy-1', FLEET_HARNESS: 'agy' },
    )
    assert.deepEqual(agyAllowChat, { decision: 'allow' })

    setMode('fleet:agy-1', 'look')
    assert.deepEqual(
      runModeHook(
        { conversationId: 'conv-1', toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } },
        { HOME: fakeHome, FLEET_ID: 'fleet:agy-1', FLEET_HARNESS: 'agy' },
      ),
      { decision: 'allow' },
    )
    assert.equal(
      runModeHook(
        { conversationId: 'conv-1', toolCall: { name: 'edit_file', args: { Path: '/tmp/a', Target: 'a', Replacement: 'b' } } },
        { HOME: fakeHome, FLEET_ID: 'fleet:agy-1', FLEET_HARNESS: 'agy' },
      ).decision,
      'deny',
    )

    // 2. Claude / Codex / Muse contract: {} on allow, hookSpecificOutput.permissionDecision='deny' on deny
    for (const harness of ['claude', 'codex', 'muse']) {
      const id = `fleet:${harness}-1`
      setMode(id, 'look')
      const allowedRead = runModeHook(
        {
          hook_event_name: 'PreToolUse',
          tool_name: harness === 'codex' ? 'exec_command' : 'Read',
          tool_input: harness === 'codex' ? { cmd: 'git status' } : { file_path: '/tmp/x' },
        },
        { HOME: fakeHome, FLEET_ID: id, FLEET_HARNESS: harness },
      )
      assert.deepEqual(allowedRead, {}, `${harness} allows read in look`)

      const deniedWrite = runModeHook(
        {
          hook_event_name: 'PreToolUse',
          tool_name: harness === 'codex' ? 'apply_patch' : 'Write',
          tool_input: harness === 'codex' ? { patch: '*** Begin Patch' } : { file_path: '/tmp/x', content: 'y' },
        },
        { HOME: fakeHome, FLEET_ID: id, FLEET_HARNESS: harness },
      )
      assert.equal(deniedWrite?.hookSpecificOutput?.permissionDecision, 'deny', `${harness} denies write in look`)

      setMode(id, 'write')
      const allowedWrite = runModeHook(
        {
          hook_event_name: 'PreToolUse',
          tool_name: harness === 'codex' ? 'apply_patch' : 'Write',
          tool_input: harness === 'codex' ? { patch: '*** Begin Patch' } : { file_path: '/tmp/x', content: 'y' },
        },
        { HOME: fakeHome, FLEET_ID: id, FLEET_HARNESS: harness },
      )
      assert.deepEqual(allowedWrite, {}, `${harness} allows write in write mode`)
    }
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('ensureModesForLiveAgents and rebuildModeFiles cover all 4 harnesses and resolve localAgentId from MintStore', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-files-4h-'))
  try {
    const configDir = path.join(fakeHome, '.config', 'tlda')
    fs.mkdirSync(configDir, { recursive: true })
    const mintStore = new MintStore(path.join(configDir, 'daemon-mints.sqlite'))
    mintStore.setFact('local-claude-1', 'fleet_id', 'fleet:claude-1')
    mintStore.setFact('local-codex-1', 'fleet_id', 'fleet:codex-1')
    mintStore.setFact('local-muse-1', 'fleet_id', 'fleet:muse-1')
    mintStore.setFact('local-agy-99', 'fleet_id', 'fleet:agy-99')
    mintStore.setFact('local-goose-1', 'fleet_id', 'fleet:goose-1')
    mintStore.close()

    const env = { HOME: fakeHome, TLDA_CONFIG_DIR: configDir }
    const ensured = ensureModesForLiveAgents([
      { fleetId: 'fleet:claude-1', harness: 'claude' },
      { fleetId: 'fleet:codex-1', harness: 'codex' },
      { fleetId: 'fleet:muse-1', harness: 'muse' },
      { fleetId: 'fleet:agy-99', harness: 'agy' },
      { fleetId: 'fleet:goose-1', harness: 'goose' },
    ], { env })

    assert.equal(ensured.length, 4)
    assert.equal(readMode('fleet:claude-1', { env }).mode, 'write')
    assert.equal(readMode('fleet:codex-1', { env }).mode, 'write')
    assert.equal(readMode('fleet:muse-1', { env }).mode, 'write')
    assert.equal(readMode('fleet:agy-99', { env }).mode, 'write')
    assert.equal(readMode('local-agy-99', { env }).mode, 'write')
    assert.equal(fs.existsSync(modeFilePath('fleet:goose-1', env)), false)

    // Server sync via rebuildModeFiles without localAgentId in server row still
    // updates local-agy-99.json via MintStore lookup so both identities agree!
    rebuildModeFiles([
      { fleetId: 'fleet:agy-99', mode: 'talk', revision: 7 },
    ], { env })

    assert.equal(readMode('fleet:agy-99', { env }).mode, 'talk')
    assert.equal(readMode('local-agy-99', { env }).mode, 'talk')
    assert.equal(readMode('local-agy-99', { env }).revision, 7)
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('mode mirroring resolves identity without decoding launch records and preserves ledger fallback', t => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-identity-'))
  const env = { HOME: configDir, TLDA_CONFIG_DIR: configDir }
  const mintStore = new MintStore(path.join(configDir, 'daemon-mints.sqlite'))
  const ledger = createLocalAgentLedger(path.join(configDir, 'fleet-daemon.db'))
  t.after(() => {
    mintStore.close()
    ledger.close()
    fs.rmSync(configDir, { recursive: true, force: true })
  })
  mintStore.setFact('local-mint', 'fleet_id', 'fleet:mint')
  const payload = JSON.stringify({ cwd: '/tmp/work', launch: 'identity lookup does not need this' })
  mintStore.setFact('local-mint', 'launch_recipe', payload)
  ledger.create({ localAgentId: 'local-stale', serverAgentId: 'fleet:mint' })
  ledger.create({ localAgentId: 'local-fallback', serverAgentId: 'fleet:fallback' })

  let launchDecodes = 0
  const parse = JSON.parse
  t.mock.method(JSON, 'parse', (value, ...args) => {
    if (value === payload) launchDecodes++
    return parse(value, ...args)
  })
  // Positive control: the existing full-record reader still decodes the recipe.
  assert.equal(mintStore.getByFleetId('fleet:mint').launchRecipe.cwd, '/tmp/work')
  assert.equal(launchDecodes, 1)
  launchDecodes = 0
  assert.equal(mintStore.getMintIdByFleetId('fleet:mint'), 'local-mint')
  assert.equal(mintStore.getMintIdByFleetId('fleet:missing'), null)

  const ensured = ensureModesForLiveAgents([
    { fleetId: 'fleet:mint', harness: 'codex' },
    { fleetId: 'fleet:fallback', harness: 'codex' },
    { fleetId: 'fleet:missing', harness: 'codex' },
  ], { env })
  assert.deepEqual(ensured.map(row => row.localAgentId), ['local-mint', 'local-fallback', null])
  assert.ok(ensured[2].skipped)
  assert.equal(fs.existsSync(modeFilePath('fleet:missing', env)), false)
  assert.equal(fs.existsSync(modeFilePath('local-stale', env)), false)

  const rebuilt = rebuildModeFiles([
    { fleetId: 'fleet:mint', mode: 'talk', revision: 7 },
    { fleetId: 'fleet:fallback', mode: 'look', revision: 8 },
  ], { env })
  assert.ok(rebuilt.every(row => row.ok))
  assert.equal(readMode('local-mint', { env }).mode, 'talk')
  assert.equal(readMode('fleet:mint', { env }).mode, 'talk')
  assert.equal(readMode('local-fallback', { env }).mode, 'look')
  assert.equal(readMode('fleet:fallback', { env }).mode, 'look')
  assert.equal(launchDecodes, 0)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildCmd } from './codex.mjs'

function extractConfigArgs(cmd) {
  const args = []
  for (const match of cmd.matchAll(/-c '((?:[^']|'\\'')*)'/g)) {
    args.push('-c', match[1].replace(/'\\''/g, "'"))
  }
  return args
}

function findCodexOnPath(envPath = process.env.PATH || '') {
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'codex')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Non-executable or absent PATH entry; continue scanning PATH.
    }
  }
  return null
}

test('fresh codex launches cannot stop at the interactive update prompt', () => {
  const cmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: process.cwd(),
  })

  assert.match(cmd, /-c 'check_for_update_on_startup=false'/)
})

test('codex launches disable the ChatGPT apps connector bridge after harnessOptions on fresh and resumed sessions', () => {
  const freshCmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: process.cwd(),
  })
  const resumeCmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    resumeId: '01a1cd4c-ba72-7751-a9fe-b8b4e65d2209',
    cwd: process.cwd(),
  })

  for (const cmd of [freshCmd, resumeCmd]) {
    assert.match(cmd, /-c 'features\.apps=false'/)
    assert.match(cmd, /-c 'mcp_servers\.tlda\.command=/)
    assert.match(cmd, /-c 'mcp_servers\.tlda\.args=/)
  }
  assert.match(resumeCmd, /resume '01a1cd4c-ba72-7751-a9fe-b8b4e65d2209'.*-c 'features\.apps=false'/)

  const overrideCmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: process.cwd(),
    harnessOptions: {
      required: ["-c 'features.apps=true'"],
    },
  })
  const appsFlags = [...overrideCmd.matchAll(/-c 'features\.apps=(true|false)'/g)].map(m => m[1])
  assert.deepEqual(appsFlags, ['true', 'false'])
})

test('codex CLI evaluates buildCmd config overrides with features.apps disabled in an isolated CODEX_HOME', (t) => {
  const codexBin = findCodexOnPath()
  if (!codexBin) {
    t.skip('codex binary not found on PATH')
    return
  }
  const codexHome = mkdtempSync(path.join(tmpdir(), 'codex-launch-test-home-'))
  t.after(() => rmSync(codexHome, { recursive: true, force: true }))
  const env = { ...process.env, CODEX_HOME: codexHome }

  const cmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: process.cwd(),
    harnessOptions: {
      required: ["-c 'features.apps=true'"],
    },
  })
  const configArgs = extractConfigArgs(cmd)
  const counterfactualArgs = configArgs.filter(
    (arg, i) => !(arg === '-c' && configArgs[i + 1] === 'features.apps=false')
      && !(i > 0 && configArgs[i - 1] === '-c' && arg === 'features.apps=false'),
  )

  const beforeFeatures = execFileSync(codexBin, [...counterfactualArgs, 'features', 'list'], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  })
  const afterFeatures = execFileSync(codexBin, [...configArgs, 'features', 'list'], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  })
  assert.match(beforeFeatures, /^apps\s+\S+\s+true$/m, 'counterfactual without final features.apps=false leaves apps enabled')
  assert.match(afterFeatures, /^apps\s+\S+\s+false$/m, 'final features.apps=false overrides earlier features.apps=true')
})

test('codex launches fetch the presence line at session start, turn start and before tools with one curl each, without blocking tools', () => {
  const cmd = buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', cwd: process.cwd(), api: 'https://tlda.example.ts.net', env: {} })
  const hook = `command="curl -sfk --max-time 2 [^"]*agent-hook\\?agent=fleet%3Atest&mode=presence-only[^"]*\\|\\| true"`
  const modeGate = `command="[^"]*agent-mode-hook\\.mjs[^"]*",timeout=5`
  assert.match(cmd, new RegExp(`hooks\\.SessionStart=\\[\\{hooks=\\[\\{type="command",${hook},timeout=30\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.UserPromptSubmit=\\[\\{hooks=\\[\\{type="command",${hook},timeout=3\\}\\]\\}\\]`))
  const pre = extractConfigArgs(cmd).find(arg => arg.startsWith('hooks.PreToolUse='))
  assert.match(pre, new RegExp(modeGate))
  assert.ok(pre.includes('matcher="^((functions|collaboration)[./])?spawn_agent$"'))
  assert.ok(pre.includes('--native-spawn'))
  assert.match(pre, new RegExp(`${hook},timeout=30,async=true`))
  assert.doesNotMatch(cmd, /notification-hook|status-hook/)
})

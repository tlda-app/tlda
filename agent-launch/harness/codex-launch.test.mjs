import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { buildCmd } from './codex.mjs'

function extractConfigArgs(cmd) {
  const args = []
  for (const match of cmd.matchAll(/-c '([^']*)'/g)) {
    args.push('-c', match[1])
  }
  return args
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

test('codex launches disable the ChatGPT apps connector bridge on fresh and resumed sessions while keeping native tlda MCP', () => {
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
  assert.match(resumeCmd, /-c 'features\.apps=false'.*resume '01a1cd4c-ba72-7751-a9fe-b8b4e65d2209'/)

  const configArgs = extractConfigArgs(freshCmd)
  const counterfactualArgs = configArgs.filter((arg, i) => !(arg === '-c' && configArgs[i + 1] === 'features.apps=false') && !(i > 0 && configArgs[i - 1] === '-c' && arg === 'features.apps=false'))
  const codexBin = existsSync('/opt/homebrew/bin/codex') ? '/opt/homebrew/bin/codex' : null
  if (codexBin) {
    const beforeFeatures = execFileSync(codexBin, [...counterfactualArgs, 'features', 'list'], { encoding: 'utf8', timeout: 5000 })
    const afterFeatures = execFileSync(codexBin, [...configArgs, 'features', 'list'], { encoding: 'utf8', timeout: 5000 })
    assert.match(beforeFeatures, /^apps\s+\S+\s+true$/m, 'counterfactual without features.apps=false leaves apps enabled')
    assert.match(afterFeatures, /^apps\s+\S+\s+false$/m, 'buildCmd config flags disable apps feature in codex')
  }
})

test('codex launches fetch the presence line at session start, turn start and before tools with one curl each, without blocking tools', () => {
  const cmd = buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', cwd: process.cwd(), api: 'https://tlda.example.ts.net' })
  const hook = `command="curl -sfk --max-time 2 [^"]*agent-hook\\?agent=fleet%3Atest&mode=presence-only[^"]*\\|\\| true"`
  assert.match(cmd, new RegExp(`hooks\\.SessionStart=\\[\\{hooks=\\[\\{type="command",${hook},timeout=30\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.UserPromptSubmit=\\[\\{hooks=\\[\\{type="command",${hook},timeout=3\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.PreToolUse=\\[\\{hooks=\\[\\{type="command",${hook},timeout=30,async=true\\}\\]\\}\\]`))
  assert.doesNotMatch(cmd, /notification-hook|status-hook/)
})

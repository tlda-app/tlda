import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCmd } from './codex.mjs'

test('fresh codex launches cannot stop at the interactive update prompt', () => {
  const cmd = buildCmd({
    fleetId: 'fleet:test',
    localAgentId: 'local:test',
    tmuxSession: 'fleet-test',
    cwd: process.cwd(),
  })

  assert.match(cmd, /-c 'check_for_update_on_startup=false'/)
})

test('codex launches fetch the presence line at session start, turn start and before tools with one curl each, without blocking tools', () => {
  const cmd = buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', cwd: process.cwd(), api: 'https://tlda.example.ts.net' })
  const hook = `command="curl -sfk --max-time 2 [^"]*agent-hook\\?agent=fleet%3Atest&mode=presence-only[^"]*\\|\\| true"`
  assert.match(cmd, new RegExp(`hooks\\.SessionStart=\\[\\{hooks=\\[\\{type="command",${hook},timeout=30\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.UserPromptSubmit=\\[\\{hooks=\\[\\{type="command",${hook},timeout=3\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.PreToolUse=\\[\\{hooks=\\[\\{type="command",${hook},timeout=30,async=true\\}\\]\\}\\]`))
  assert.doesNotMatch(cmd, /notification-hook|status-hook/)
})

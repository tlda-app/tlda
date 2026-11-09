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

test('codex launches fetch the presence line at session start, turn start and before tools, without blocking tools', () => {
  const cmd = buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', cwd: process.cwd() })
  const presence = 'claude-status-hook.mjs --presence-only'
  assert.match(cmd, new RegExp(`hooks\\.SessionStart=\\[\\{hooks=\\[\\{type="command",command="[^"]*${presence}",timeout=30\\}\\]\\}\\]`))
  assert.match(cmd, new RegExp(`hooks\\.UserPromptSubmit=\\[.*native-subagent-notification-hook\\.mjs.*${presence}",timeout=30`))
  assert.match(cmd, new RegExp(`hooks\\.PreToolUse=\\[\\{hooks=\\[\\{type="command",command="[^"]*${presence}",timeout=30,async=true\\}\\]\\}\\]`))
})

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCmd } from './claude.mjs'

function hooksOf(cmd) {
  const settings = cmd.match(/--settings '(\{.*?\})'/)
  assert.ok(settings, 'the launch carries hook settings')
  return JSON.parse(settings[1]).hooks
}

test('only turn start and session start wait on the status hook; tool and turn-end hooks run in the background', () => {
  const hooks = hooksOf(buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', model: 'sonnet', env: {} }))
  const statusHook = event => hooks[event].flatMap(group => group.hooks).find(h => h.command.endsWith('claude-status-hook.mjs'))
  for (const event of ['UserPromptSubmit', 'SessionStart']) assert.equal(statusHook(event).async, undefined, event)
  for (const event of ['PreToolUse', 'Stop', 'StopFailure']) assert.equal(statusHook(event).async, true, event)
})

test('prompt hooks wait at most 3 s, because the person waits on them; the rest allow 30 s to start under load', () => {
  const hooks = hooksOf(buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', model: 'sonnet', env: {} }))
  for (const [event, groups] of Object.entries(hooks)) {
    const expected = event === 'UserPromptSubmit' ? 3 : 30
    for (const hook of groups.flatMap(group => group.hooks)) assert.equal(hook.timeout, expected, `${event}: ${hook.command}`)
  }
})

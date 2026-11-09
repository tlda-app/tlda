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

test('every hook allows 30 s to start: under load node start alone took more than 5 s and Claude printed a timeout in every terminal', () => {
  const hooks = hooksOf(buildCmd({ fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', model: 'sonnet', env: {} }))
  for (const [event, groups] of Object.entries(hooks)) {
    for (const hook of groups.flatMap(group => group.hooks)) assert.equal(hook.timeout, 30, `${event}: ${hook.command}`)
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCmd } from './claude.mjs'

const LAUNCH = { fleetId: 'fleet:test', localAgentId: 'local:test', tmuxSession: 'fleet-test', model: 'sonnet', api: 'https://tlda.example.ts.net', env: {} }

function hooksOf(cmd) {
  // The settings argument is single-quoted for the shell; '\'' is a quote.
  const settings = cmd.match(/--settings '((?:[^']|'\\'')*)'/)
  assert.ok(settings, 'the launch carries hook settings')
  return JSON.parse(settings[1].replace(/'\\''/g, "'")).hooks
}

test('only turn start and session start wait on the status hook; tool and turn-end hooks run in the background', () => {
  const hooks = hooksOf(buildCmd(LAUNCH))
  const statusHook = event => hooks[event].flatMap(group => group.hooks).find(h => h.command.includes('/api/fleet/agent-hook?agent=fleet%3Atest'))
  for (const event of ['UserPromptSubmit', 'SessionStart']) assert.equal(statusHook(event).async, undefined, event)
  for (const event of ['PreToolUse', 'Stop', 'StopFailure']) assert.equal(statusHook(event).async, true, event)
})

test('prompt hooks wait at most 3 s, because the person waits on them; the rest allow 30 s to start under load', () => {
  const hooks = hooksOf(buildCmd(LAUNCH))
  for (const [event, groups] of Object.entries(hooks)) {
    for (const hook of groups.flatMap(group => group.hooks)) {
      if (hook.command.includes('agent-mode-hook.mjs')) {
        assert.equal(hook.timeout, 5, `${event}: ${hook.command}`)
        continue
      }
      const expected = hook.command.endsWith('--native-spawn') ? 15 : event === 'UserPromptSubmit' ? 3 : 30
      assert.equal(hook.timeout, expected, `${event}: ${hook.command}`)
    }
  }
})

test('status hooks stay separate from the mode and spawn gates', () => {
  const hooks = hooksOf(buildCmd(LAUNCH))
  assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', 'SessionStart', 'Stop', 'StopFailure', 'UserPromptSubmit'])
  for (const [event, groups] of Object.entries(hooks)) {
    const commands = groups.filter(group => group.matcher !== '^(Agent|Task)$').flatMap(group => group.hooks).map(h => h.command)
    if (event === 'PreToolUse') {
      assert.match(groups.find(group => group.matcher === '^(Agent|Task)$').hooks[0].command, /education-hook\.mjs.* --native-spawn$/)
      assert.equal(commands.length, 2, event)
      assert.match(commands[0], /agent-mode-hook\.mjs$/, event)
      assert.match(commands[1], /^curl -sfk --max-time 2 .*'https:\/\/tlda\.example\.ts\.net\/api\/fleet\/agent-hook\?agent=fleet%3Atest' 2>\/dev\/null \|\| true$/, event)
      assert.doesNotMatch(commands[1], /node|\.mjs/, event)
      continue
    }
    assert.equal(commands.length, 1, event)
    assert.match(commands[0], /^curl -sfk --max-time 2 .*'https:\/\/tlda\.example\.ts\.net\/api\/fleet\/agent-hook\?agent=fleet%3Atest' 2>\/dev\/null \|\| true$/, event)
    assert.doesNotMatch(commands[0], /node|\.mjs/, event)
  }
})

test('a launch with no server or identity installs no hooks', () => {
  assert.doesNotMatch(buildCmd({ ...LAUNCH, api: null, fleetId: null, localAgentId: null }), /--settings/)
})

test('every claude launch disables interactive feedback surveys', () => {
  assert.match(buildCmd(LAUNCH), /\bCLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1\b/)
  assert.match(buildCmd({ ...LAUNCH, api: null }), /\bCLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1\b/)
})

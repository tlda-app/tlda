import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentHookHandler } from './agent-hook.mjs'
import { nativeSubagentObligationsText } from '../../shared/native-subagent-obligations.mjs'

const LINE = '[presence] Skip is here (browser open), viewing deck p3; reported 2 s ago.'
const NATIVE = [{
  event_id: 42, child_agent_id: 'fleet:child', child_name: 'parent:worker',
  sender_name: 'skip', native_agent_id: 'worker',
}]

function handler({ presence = LINE, native = [], failing = {} } = {}) {
  const calls = { forwarded: [], presence: [], native: 0, errors: [] }
  const handle = createAgentHookHandler({
    forwardEvidence: async evidence => {
      calls.forwarded.push(evidence)
      if (failing.forward) throw new Error('daemon unreachable')
      return { admitted: true }
    },
    presenceLineFor: async (agentId, options) => {
      calls.presence.push(options)
      if (failing.presence) throw new Error('presence broke')
      return presence
    },
    nativeNotificationsFor: async () => {
      calls.native += 1
      if (failing.native) throw new Error('native broke')
      return native
    },
    logError: message => calls.errors.push(message),
  })
  return { handle, calls }
}

const output = text => (text ? JSON.parse(text).hookSpecificOutput : null)

test('turn start: the presence line, forced, plus native obligations, as one UserPromptSubmit context; no status edge', async () => {
  const { handle, calls } = handler({ native: NATIVE })
  const out = output(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'UserPromptSubmit' }, authenticated: true }))
  assert.equal(out.hookEventName, 'UserPromptSubmit')
  assert.equal(out.additionalContext, `${LINE}\n${nativeSubagentObligationsText(NATIVE)}`)
  assert.deepEqual(calls.presence, [{ force: true }])
  assert.equal(calls.forwarded.length, 0)
})

test('the native obligation text is the one the notification hook printed', () => {
  assert.equal(
    nativeSubagentObligationsText(NATIVE),
    'Pending native-subagent delivery obligations:\n- Native child parent:worker (fleet:child) has a pending tlda inbox message from skip (event 42). Use the native SendMessage tool to tell existing agent id worker: Call tlda inbox() now and act on every message it returns.\n',
  )
})

test('a tool call forwards its status edge and gets the line only when presence says it changed', async () => {
  const { handle, calls } = handler()
  const out = output(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, authenticated: true }))
  assert.equal(out.additionalContext, LINE)
  assert.deepEqual(calls.forwarded, [{ agent_id: 'fleet:a', hook_event_name: 'PreToolUse', activity: 'thinking', tool: 'Bash' }])
  assert.deepEqual(calls.presence, [{ force: false }])
  assert.equal(calls.native, 0)
})

test('Stop forwards idle and prints nothing: Stop context would start another turn', async () => {
  const { handle, calls } = handler()
  assert.equal(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'Stop' }, authenticated: true }), '')
  assert.deepEqual(calls.forwarded.map(e => e.activity), ['idle'])
  assert.equal(calls.presence.length, 0)
})

test('presence-only (Codex) never forwards an edge', async () => {
  const { handle, calls } = handler()
  const out = output(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'PreToolUse', tool_name: 'shell' }, presenceOnly: true, authenticated: true }))
  assert.equal(out.additionalContext, LINE)
  assert.equal(calls.forwarded.length, 0)
})

test('without a token there is no presence line, but the edge and native obligations still flow', async () => {
  const { handle, calls } = handler({ native: NATIVE })
  const out = output(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'UserPromptSubmit' }, authenticated: false }))
  assert.equal(out.additionalContext, nativeSubagentObligationsText(NATIVE))
  assert.equal(calls.presence.length, 0)
})

test('failures leave the output empty and are logged on the server, never printed to the agent', async () => {
  const { handle, calls } = handler({ failing: { forward: true, presence: true, native: true } })
  assert.equal(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'UserPromptSubmit' }, authenticated: true }), '')
  assert.equal(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, authenticated: true }), '')
  assert.equal(calls.errors.length, 4)
  assert.match(calls.errors.join('\n'), /forward failed: agent=fleet:a error=daemon unreachable/)
})

test('nothing to say means an empty body', async () => {
  const { handle } = handler({ presence: null })
  assert.equal(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'SessionStart' }, authenticated: true }), '')
})

test('the answer does not wait on the daemon forward', async () => {
  let release
  const handle = createAgentHookHandler({
    forwardEvidence: () => new Promise(resolve => { release = resolve }),
    presenceLineFor: async () => LINE,
    nativeNotificationsFor: async () => [],
    logError: () => {},
  })
  const out = output(await handle({ agentId: 'fleet:a', event: { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, authenticated: true }))
  assert.equal(out.additionalContext, LINE)
  assert.equal(typeof release, 'function', 'the forward was started')
  release()
})

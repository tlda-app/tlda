import assert from 'node:assert/strict'
import test from 'node:test'
import { extractRecordOutputsWithState } from '../bin/fleet-jsonl-ingester.mjs'
import { createNativeTaskState } from './native-task-events.mjs'
import { nativeSubagentEvents } from './native-subagent-events.mjs'

const timestamp = '2026-10-01T12:00:00Z'
const child = { harnessChildId: 'agent-a', agentPath: '/root/a', parentSessionId: 'thread-parent', historyStart: 10 }

test('Claude attributes a sidechain brief, successful exchanges and returned result; a quoted notice is human text', () => {
  const state = createNativeTaskState()
  const brief = { type: 'user', timestamp, uuid: 'brief', agentId: 'agent-a', isSidechain: true, parentUuid: null,
    message: { content: 'Organize the existing introduction.' } }
  const read = (record, nativeSubagent = null) => extractRecordOutputsWithState({
    harnessKind: 'claude', terminalChat: !nativeSubagent, nativeSubagent,
  }, { timestamp, ...record }, state)
  const native = outputs => outputs.filter(o => o.type === 'nativeSubagent').map(o => o.event)
  const outputs = read(brief, child)
  assert.equal(native(outputs)[0].text, brief.message.content)
  assert.equal(outputs.some(o => o.type === 'terminalChat'), false)
  const send = (target, id) => ({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'SendMessage', id, input: { to: target, message: 'same words' } },
  ] } })
  const result = (id, success) => ({ type: 'user', toolUseResult: { success }, message: { content: [
    { type: 'tool_result', tool_use_id: id, is_error: !success },
  ] } })
  for (const [target, scope, direction] of [['agent-a', null, 'to_child'], ['parent', child, 'to_parent']]) {
    assert.deepEqual(native(read(send(target, target), scope)), [])
    assert.deepEqual(native(read(result(target, true), scope)).map(e => [e.peer, e.direction, e.text]), [[target, direction, 'same words']])
  }
  read(send('agent-a', 'failed'))
  assert.deepEqual(native(read(result('failed', false))), [])
  const notice = { type: 'user', uuid: 'note', message: {
    content: '<task-notification><task-id>agent-a</task-id><tool-use-id>spawn</tool-use-id><status>completed</status><result>Final reply</result></task-notification>',
  } }
  assert.deepEqual(native(read(notice)), [])
  assert.equal(native(read({ ...notice, origin: { kind: 'task-notification' } }))[0].kind, 'return')
  assert.equal(read({ type: 'user', message: { content: 'My own typed message' } }).some(o => o.type === 'terminalChat'), true)
})

test('Codex uses the structured addressees and body, including encrypted and forked records', () => {
  const state = {}
  function receive(type, author, recipient, text, ordinal, scope) {
    const header = `Message Type: ${type}\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`
    const content = [{ type: 'input_text', text: header + (text || '') }]
    if (!text) content.push({ type: 'encrypted_content', encrypted_content: 'secret' })
    return nativeSubagentEvents('codex', { timestamp, ordinal, type: 'response_item',
      payload: { type: 'agent_message', id: `msg-${ordinal}`, author, recipient, content } }, state, scope)
  }
  assert.deepEqual(receive('NEW_TASK', '/root', '/root/a', 'inherited', 2, child), [])
  assert.equal(receive('NEW_TASK', '/root', '/root/a', 'brief', 11, child)[0].kind, 'spawn')
  assert.equal(receive('NEW_TASK', '/root', '/root/a', 'followup', 12, child)[0].kind, 'message')
  assert.equal(receive('MESSAGE', '/root', '/root/a', '', 13, child)[0].text, 'Codex stored this message body encrypted')
  assert.deepEqual(receive('MESSAGE', '/root/b', '/root/a', 'sibling', 14, child), [])
  assert.equal(receive('FINAL_ANSWER', '/root/a', '/root', 'final answer', 32)[0].direction, 'to_parent')
  assert.deepEqual(nativeSubagentEvents('codex', { type: 'inter_agent_communication_metadata', payload: { trigger_turn: true } }, state), [])
})

test('Codex legacy calls need a matching successful result', () => {
  const state = {}
  const read = payload => nativeSubagentEvents('codex', { timestamp, type: 'response_item', payload }, state)
  const call = (name, id, args) => read({ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) })
  const result = (id, output) => read({ type: 'function_call_output', call_id: id, output: JSON.stringify(output) })
  call('spawn_agent', 'a', { message: 'First brief' })
  call('spawn_agent', 'b', { message: 'Other brief' })
  assert.equal(result('b', { agent_id: 'second' })[0].text, 'Other brief')
  assert.equal(result('a', { agent_id: 'first' })[0].peer, 'first')
  call('send_input', 's', { id: 'first', message: 'clarification' })
  assert.equal(result('s', { submission_id: 'ok' })[0].text, 'clarification')
  call('wait', 'w', {})
  const status = { status: { first: { completed: 'Finished.' }, second: 'running' } }
  const [completion] = result('w', status)
  assert.equal(completion.kind, 'return')
  call('wait', 'repeat', {})
  assert.equal(result('repeat', status)[0].record_id, completion.record_id)
  call('send_input', 'again', { id: 'first', message: 'Check again' })
  result('again', { submission_id: 'ok2' })
  call('wait', 'after-followup', {})
  assert.notEqual(result('after-followup', status)[0].record_id, completion.record_id)
})

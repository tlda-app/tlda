import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { matchesLocalParentThread, parentTranscriptContainsToolUse, sessionMayHaveNativeChildren } from './lib/native-parent-thread.mjs'

test('matches the MCP parent thread from either local identity source', () => {
  assert.equal(matchesLocalParentThread('claude-session', 'claude-session', null), true)
  assert.equal(matchesLocalParentThread('codex-thread', null, 'codex-thread'), true)
})

test('does not claim a native child thread as the parent', () => {
  assert.equal(matchesLocalParentThread('child-thread', 'parent-thread', 'parent-thread'), false)
  assert.equal(matchesLocalParentThread(null, 'parent-thread', 'parent-thread'), false)
})

test('recognizes a Claude parent tool use from its transcript tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-parent-tool-use-'))
  const transcript = path.join(dir, 'parent.jsonl')
  try {
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_parent' }] } })}\n`)
    assert.equal(parentTranscriptContainsToolUse(transcript, 'toolu_parent'), true)
    assert.equal(parentTranscriptContainsToolUse(transcript, 'toolu_child'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a session may have native children only if Claude wrote a subagent transcript for it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-native-children-'))
  const transcript = path.join(dir, 'parent.jsonl')
  try {
    fs.writeFileSync(transcript, '{}\n')
    assert.equal(sessionMayHaveNativeChildren(transcript), false)
    fs.mkdirSync(path.join(dir, 'parent', 'subagents'), { recursive: true })
    assert.equal(sessionMayHaveNativeChildren(transcript), false)
    fs.writeFileSync(path.join(dir, 'parent', 'subagents', 'agent-a1.jsonl'), '{}\n')
    assert.equal(sessionMayHaveNativeChildren(transcript), true)
    assert.equal(sessionMayHaveNativeChildren(null), true, 'unknown is not none')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

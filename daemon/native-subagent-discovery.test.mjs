import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claudeForkBrief } from '../bin/fleet-jsonl-ingester.mjs'

import {
  nativeSubagentDescriptor,
  nativeSubagentOperationId,
} from './jsonl-ingestor.mjs'

test('describes Codex native subagent ownership from session metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-codex-subagent-'))
  const transcript = join(dir, 'rollout-child.jsonl')
  try {
    writeFileSync(transcript, `${JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'child-thread',
        parent_thread_id: 'parent-thread',
        thread_source: 'subagent',
        agent_nickname: 'worker',
        cwd: '/work/child',
      },
    })}\n`)
    assert.deepEqual(await nativeSubagentDescriptor(transcript), {
      harnessKind: 'codex',
      harnessChildId: 'child-thread',
      parentSessionId: 'parent-thread',
      childName: 'worker',
      cwd: '/work/child',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('describes Claude native subagent ownership from sidechain metadata and path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-claude-subagent-'))
  const transcriptDir = join(dir, 'parent-session', 'subagents')
  const transcript = join(transcriptDir, 'agent-child-id.jsonl')
  try {
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(transcript, `${JSON.stringify({
      isSidechain: true,
      agentId: 'child-id',
      type: 'user',
    })}\n`)
    assert.deepEqual(await nativeSubagentDescriptor(transcript), {
      harnessKind: 'claude',
      harnessChildId: 'child-id',
      parentSessionId: 'parent-session',
      childName: null,
      cwd: null,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('native subagent observation operation id is stable and ownership-scoped', () => {
  const input = {
    daemonKey: 'mini:testing',
    parentAgentId: 'fleet:parent',
    harnessKind: 'codex',
    harnessChildId: 'child-thread',
  }
  assert.equal(nativeSubagentOperationId(input), nativeSubagentOperationId(input))
  assert.notEqual(
    nativeSubagentOperationId(input),
    nativeSubagentOperationId({ ...input, parentAgentId: 'fleet:other' }),
  )
})

test('a Claude fork gets the prompt from the matching parent tool-use id', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-claude-fork-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const parent = join(dir, 'parent.jsonl'), meta = join(dir, 'agent-child.meta.json')
  const file = join(dir, 'agent-child.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'fork-context-ref', parentSessionId: 'parent', agentId: 'child' }))
  writeFileSync(meta, JSON.stringify({ toolUseId: 'second' }))
  writeFileSync(parent, JSON.stringify({ type: 'assistant', sessionId: 'parent', timestamp: '2026-10-01T12:00:00Z',
    message: { content: ['first', 'second'].map(id => ({ type: 'tool_use', name: 'Agent', id, input: { prompt: id } })) } }))
  assert.equal((await nativeSubagentDescriptor(file)).fork, true)
  assert.equal((await claudeForkBrief({ parent, meta }, 'parent')).text, 'second')
  assert.equal(await claudeForkBrief({ parent, meta }, 'other'), null)
})

test('descriptor discovery lets other event-loop work run before completing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-subagent-io-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript = join(dir, 'child.jsonl')
  writeFileSync(transcript, JSON.stringify({ isSidechain: true, agentId: 'child', sessionId: 'parent' }) + '\n')
  let otherWorkRan = false
  const otherWork = setImmediate(() => { otherWorkRan = true })
  t.after(() => clearImmediate(otherWork))
  const descriptor = await nativeSubagentDescriptor(transcript)
  assert.equal(otherWorkRan, true)
  assert.equal(descriptor.harnessChildId, 'child')
})

test('descriptor reads preserve first-record boundaries, partial writes and the existing size limit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-subagent-record-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript = join(dir, 'child.jsonl')
  const record = padding => JSON.stringify({ padding, isSidechain: true, agentId: 'child', sessionId: 'parent' })
  const long = record('é'.repeat(40_000))
  for (const content of [long, long + '\n' + record('another record')]) {
    writeFileSync(transcript, content)
    const descriptor = await nativeSubagentDescriptor(transcript)
    assert.equal(descriptor.harnessChildId, 'child')
    assert.equal(descriptor.parentSessionId, 'parent')
  }
  writeFileSync(transcript, long.slice(0, 200))
  assert.equal(await nativeSubagentDescriptor(transcript), null)
  writeFileSync(transcript, long)
  assert.equal((await nativeSubagentDescriptor(transcript)).harnessChildId, 'child')
  writeFileSync(transcript, record('x'.repeat(2 * 1024 * 1024)) + '\n')
  assert.equal(await nativeSubagentDescriptor(transcript), null)
  rmSync(transcript)
  assert.equal(await nativeSubagentDescriptor(transcript), null)
})

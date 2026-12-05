import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { MintStore } from '../daemon/mint-store.mjs'

// A native subagent shares its parent's MCP process, so each of its tlda calls
// asks the server, which asks the daemon, whether the caller is a native child.
// A binding never changes, so a subagent asks once: its later calls reuse the
// answer, and a daemon disconnect or stall no longer refuses them.
const root = mkdtempSync(join(tmpdir(), 'native-binding-cache-'))
const session = join(root, 'projects', 'parent-session.jsonl')
const subagents = join(root, 'projects', 'parent-session', 'subagents')
mkdirSync(subagents, { recursive: true })
writeFileSync(session, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_parent' }] } })}\n`)
// A Claude subagent transcript as written: sidechain records carrying the tool uses.
const toolUse = (agentId, id) => JSON.stringify({ isSidechain: true, agentId, type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__tlda__thread', input: {} }] } })
writeFileSync(join(subagents, 'agent-aaaa1111.jsonl'), [toolUse('aaaa1111', 'toolu_a_first'), toolUse('aaaa1111', 'toolu_a_second')].join('\n') + '\n')
writeFileSync(join(subagents, 'agent-bbbb2222.jsonl'), toolUse('bbbb2222', 'toolu_b_first') + '\n')
const store = new MintStore(join(root, 'daemon-mints.sqlite'))
store.db.prepare('INSERT INTO daemon_mints (mint_id, fleet_id, session_id, session_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  .run('mint-parent', 'fleet:parent01', 'parent-session', session, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')
store.db.close()
copyFileSync(join(process.env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda'), 'daemon.yaml'), join(root, 'daemon.yaml'))
process.env.TLDA_CONFIG_DIR = root
process.env.FLEET_ID = 'fleet:parent01'
process.env.FLEET_MINT_ID = 'mint-parent'
process.env.TLDA_NATIVE_LOOKUP_WINDOW_MS = '300'
delete process.env.CLAUDE_CODE_REMOTE

const lookups = []
let answer = () => ({ status: 200, body: { child_agent_id: 'fleet:childA', native_agent_id: 'aaaa1111', harness: 'claude' } })
globalThis.fetch = async (url) => {
  lookups.push(String(url))
  const { status, body } = answer(String(url))
  return { status, ok: status >= 200 && status < 300, json: async () => body ?? {} }
}
const { nativeChildBinding } = await import('../mcp-server/fleet-tools.mjs')
test.after(() => rmSync(root, { recursive: true, force: true }))

test('a subagent asks who it is once; its later calls reuse the binding without a round trip', async () => {
  lookups.length = 0
  assert.equal((await nativeChildBinding(null, 'toolu_a_first')).child_agent_id, 'fleet:childA')
  assert.equal(lookups.length, 1)
  // The same subagent's next call, a different tool use: no lookup, even with
  // the daemon unreachable.
  answer = () => ({ status: 502, body: { error: 'daemon request timed out' } })
  assert.equal((await nativeChildBinding(null, 'toolu_a_second')).child_agent_id, 'fleet:childA')
  assert.equal(lookups.length, 1)
})

test('another subagent still asks for its own binding', async () => {
  lookups.length = 0
  answer = () => ({ status: 200, body: { child_agent_id: 'fleet:childB', native_agent_id: 'bbbb2222', harness: 'claude' } })
  assert.equal((await nativeChildBinding(null, 'toolu_b_first')).child_agent_id, 'fleet:childB')
  assert.equal(lookups.length, 1)
})

test('a Codex thread is answered once by its thread id', async () => {
  lookups.length = 0
  answer = () => ({ status: 200, body: { child_agent_id: 'fleet:childC', native_agent_id: 'thread-c', harness: 'codex' } })
  assert.equal((await nativeChildBinding('thread-c', null)).child_agent_id, 'fleet:childC')
  assert.equal((await nativeChildBinding('thread-c', null)).child_agent_id, 'fleet:childC')
  assert.equal(lookups.length, 1)
})

test('"no binding" is not remembered: a child the daemon registers late is still found', async () => {
  lookups.length = 0
  answer = () => ({ status: 404 })
  assert.equal(await nativeChildBinding('thread-late', null), null)
  answer = () => ({ status: 200, body: { child_agent_id: 'fleet:childL', native_agent_id: 'thread-late', harness: 'codex' } })
  assert.equal((await nativeChildBinding('thread-late', null)).child_agent_id, 'fleet:childL')
  assert.equal(lookups.length, 2)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MintStore } from '../daemon/mint-store.mjs'

// A top-level agent whose tool use is not yet in its transcript tail used to
// ask the server whether it was a native child; the server asks the daemon,
// which took 2-5 s on testing, so refusing on a lookup timeout (8eb3052cd)
// refused ordinary calls and was reverted (3791b8929), leaving a child with no
// answer to run as its parent. Now only a session that has native children
// asks, and an unanswered lookup refuses.
const root = mkdtempSync(join(tmpdir(), 'native-child-identity-'))
const session = join(root, 'projects', 'parent-session.jsonl')
mkdirSync(join(root, 'projects'), { recursive: true })
writeFileSync(session, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_parent' }] } })}\n`)
const store = new MintStore(join(root, 'daemon-mints.sqlite'))
store.db.prepare('INSERT INTO daemon_mints (mint_id, fleet_id, session_id, session_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
  .run('mint-parent', 'fleet:parent01', 'parent-session', session, '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z')
store.db.close()
// The MCP server reads its configuration from the same directory.
copyFileSync(join(process.env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda'), 'daemon.yaml'), join(root, 'daemon.yaml'))
process.env.TLDA_CONFIG_DIR = root
process.env.FLEET_ID = 'fleet:parent01'
// A daemon-backed machine, not a Claude cloud session (whose process the
// lookup skips: test/native-binding-cloud-seat.test.mjs).
delete process.env.CLAUDE_CODE_REMOTE
process.env.FLEET_MINT_ID = 'mint-parent'
process.env.TLDA_NATIVE_LOOKUP_WINDOW_MS = '300'

let hits = 0
globalThis.fetch = async () => { hits++; return { status: 502, ok: false, json: async () => ({ error: 'daemon request timed out' }) } }
const { handleFleetTool, nativeChildBinding } = await import('../mcp-server/fleet-tools.mjs')
test.after(() => rmSync(root, { recursive: true, force: true }))

test('a parent with no native children never asks who is calling', async () => {
  hits = 0
  assert.equal(await nativeChildBinding(null, 'toolu_not_yet_in_the_tail'), null)
  assert.equal(hits, 0)
})

test('once a native child exists, an unanswered lookup refuses the call instead of running it as the parent', async () => {
  mkdirSync(join(root, 'projects', 'parent-session', 'subagents'), { recursive: true })
  writeFileSync(join(root, 'projects', 'parent-session', 'subagents', 'agent-a1.jsonl'), '{}\n')
  hits = 0
  const result = await handleFleetTool('inbox', { peek: true }, { toolUseId: 'toolu_from_the_child' })
  assert.ok(hits > 0)
  assert.equal(result?.isError, true, JSON.stringify(result))
  assert.match(result.content[0].text, /inbox refused/)
  assert.match(result.content[0].text, /daemon request timed out/)
  // The parent's own tool use is still recognized without asking.
  hits = 0
  assert.equal(await nativeChildBinding(null, 'toolu_parent'), null)
  assert.equal(hits, 0)
})

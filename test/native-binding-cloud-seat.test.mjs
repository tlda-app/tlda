import assert from 'node:assert/strict'
import test from 'node:test'

// A Claude cloud session (scripts/claude-cloud-worker/join.mjs, which serves
// only under CLAUDE_CODE_REMOTE=true) runs no tlda daemon, and only a daemon
// registers native children, so no binding can exist for its caller. Its tool
// calls must not wait on, or be refused by, the native-child lookup. Here that
// lookup never answers -- as a fetch stalled behind the container's tailnet
// proxy did, using the whole 15 s window and then refusing the call -- and a
// 409 (no daemon route) is answered as fast as the server can, so any request
// to the route at all shows up in `bindingHits`.
process.env.CLAUDE_CODE_REMOTE = 'true'
process.env.FLEET_ID = 'fleet:cloudseat1'
delete process.env.FLEET_MINT_ID
delete process.env.TLDA_NATIVE_LOOKUP_WINDOW_MS

let bindingHits = 0
let bindingAnswer = 'stall'
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes('/api/fleet/native-subagent-binding/')) {
    bindingHits++
    if (bindingAnswer === '409') return { status: 409, ok: false, statusText: 'Conflict', json: async () => ({ error: 'agent has no daemon route' }) }
    return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(opts.signal.reason)))
  }
  return { status: 200, ok: true, json: async () => ({}), text: async () => '{}' }
}

const { handleFleetTool, nativeChildBinding } = await import('../mcp-server/fleet-tools.mjs')

test('a cloud seat answers its own identity without asking the server', { timeout: 2000 }, async () => {
  bindingHits = 0; bindingAnswer = 'stall'
  assert.equal(await nativeChildBinding(null, 'toolu_cloud'), null)
  assert.equal(await nativeChildBinding('thread-not-mine', 'toolu_cloud'), null)
  assert.equal(bindingHits, 0)
})

test('a cloud seat tool call is not refused while the lookup route stalls', { timeout: 3000 }, async () => {
  bindingHits = 0; bindingAnswer = 'stall'
  const started = Date.now()
  // A tool name the handler rejects locally, so the only thing the call could
  // wait on is the identity lookup in front of every tool.
  const result = await handleFleetTool('no-such-tool', {}, { toolUseId: 'toolu_cloud_call' })
  assert.doesNotMatch(result?.content?.[0]?.text || '', /could not establish whether this caller is a native subagent/)
  assert.equal(bindingHits, 0)
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`)
})

test('a cloud seat whose route answers 409 does not spin on it', { timeout: 2000 }, async () => {
  bindingHits = 0; bindingAnswer = '409'
  assert.equal(await nativeChildBinding(null, 'toolu_cloud_409'), null)
  assert.equal(bindingHits, 0)
})

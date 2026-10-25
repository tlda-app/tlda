// A wake that finds a Claude already running sends it nothing: there is no
// kickoff to recover from its composer, because none is ever typed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { spawn } from './index.mjs'
import { MintStore } from '../daemon/mint-store.mjs'

const CONFIG = { modelSpecs: { sonnet: { alias: 'sonnet', id: 'claude-sonnet-4-5', harness: 'claude' } } }
const PERMISSION_SET = {
  type: 'permission-set',
  name: 'test',
  operations: { read: { allow: ['/tmp'], deny: [] }, write: { allow: ['/tmp'], deny: [] }, spawn: { allow: [], deny: [] } },
  rules: [],
}

test('a wake that finds a Claude running sends no keys and reports it already awake', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-claude-live-wake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mintStorePath = join(dir, 'mints.sqlite')
  const store = new MintStore(mintStorePath)
  try {
    store.ensure('mint-claude-live')
    store.setFact('mint-claude-live', 'fleet_id', 'fleet:claude-live')
    store.setFact('mint-claude-live', 'friendly_name', 'claude-live')
    store.updateLaunchRecipe('mint-claude-live', { kind: 'claude', model: 'sonnet', cwd: dir })
    store.updateProcessState('mint-claude-live', {
      fleet_id: 'fleet:claude-live', local_agent_id: 'mint-claude-live', name: 'claude-live', harness: 'claude', model: 'sonnet',
      tmuxName: 'fleet-claude-live', tmux_session: 'fleet-claude-live', cwd: dir, permission_grant: 'test',
    })
  } finally {
    store.close()
  }
  const sent = []
  const result = await spawn({
    spawnMode: 'respawn', agentId: 'fleet:claude-live', model: 'sonnet', config: CONFIG, mintStorePath,
    permissionSet: PERMISSION_SET,
    _deps: {
      resolveApi: () => ({ base: 'https://example.invalid' }),
      sessionRuntimeState: async () => ({ runtime: true, mcp: true }),
      spawnTmux: async () => { sent.push('spawnTmux'); return false },
      submitParkedKickoff: async (...args) => { sent.push(['submitParkedKickoff', ...args]); return { observed: true, parked: false, submitted: false } },
    },
  })
  assert.equal(result.alreadyAlive, true)
  assert.equal(result.harness, 'claude')
  assert.deepEqual(sent, [], 'nothing was launched and nothing was sent to the composer')
})

// A wake into a session that already holds a live pane with no harness (a bare
// shell left behind) is declined without touching the pane. The decline created
// nothing, so it must not keep a cap reservation: repeated wakes against that
// session used to retain one slot each until the cap was exhausted.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { spawn } from './index.mjs'
import { spawnTmux } from './tmux.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { createAgentCapGate } from '../daemon/agent-cap.mjs'

const CONFIG = { modelSpecs: { agy: { alias: 'agy', id: 'gemini-3-pro', harness: 'agy' } } }
const PERMISSION_SET = {
  type: 'permission-set',
  name: 'test',
  operations: { read: { allow: ['/tmp'], deny: [] }, write: { allow: ['/tmp'], deny: [] }, spawn: { allow: [], deny: [] } },
  rules: [],
}
const SESSION = 'fleet-classroom-deputy-sol'

function seedMint(dir) {
  const mintStorePath = join(dir, 'mints.sqlite')
  const store = new MintStore(mintStorePath)
  try {
    store.ensure('mint-sol')
    store.setFact('mint-sol', 'fleet_id', 'fleet:sol')
    store.setFact('mint-sol', 'friendly_name', 'classroom-deputy-sol')
    store.updateLaunchRecipe('mint-sol', { kind: 'agy', model: 'agy', cwd: dir })
    store.updateProcessState('mint-sol', {
      fleet_id: 'fleet:sol', local_agent_id: 'mint-sol', name: 'classroom-deputy-sol', harness: 'agy', model: 'agy',
      tmuxName: SESSION, tmux_session: SESSION, cwd: dir, permission_grant: 'test',
    })
  } finally {
    store.close()
  }
  return mintStorePath
}

test('repeated wakes into a live bare-shell session leave no cap reservation behind', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-wake-declined-cap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mintStorePath = seedMint(dir)

  const tmuxCalls = []
  // The session exists with one live pane (zsh) and no harness in it.
  const tmuxExec = async (_socket, ...args) => {
    tmuxCalls.push(args[0])
    if (args[0] === 'display-message') return { stdout: '%7 0\n' }
    throw new Error(`unexpected tmux ${args.join(' ')}`)
  }
  const terminated = []
  const census = { probed: true, names: [], uncertain: [], panesProbed: true, paneIds: ['%7'], sessionNames: [SESSION] }
  const gate = createAgentCapGate({
    readCap: () => 2,
    daemonKey: 'mini:testing',
    probe: async () => census,
    // The real terminator cannot confirm a session it did not create.
    terminate: async ownership => {
      terminated.push(ownership)
      return { confirmedGone: false, reason: `${ownership.session} exists but this launch did not report an owned pane` }
    },
  })

  // Wired as bin/fleet-daemon.mjs wires its wake.
  const wake = () => gate.run('wake', { name: 'classroom-deputy-sol' }, slot => spawn({
    spawnMode: 'respawn', agentId: 'fleet:sol', model: 'agy', config: CONFIG, mintStorePath,
    identityConfigDir: dir, identityFilePath: join(dir, 'identity.json'), claudeProjectsBase: dir, codexSessionsBase: dir,
    permissionSet: PERMISSION_SET,
    onBeforeProcessStart: ({ tmuxSession }) => slot?.markStarting(tmuxSession),
    onProcessCreated: ({ paneId }) => slot?.setPane(paneId),
    onProcessNotStarted: () => slot?.markNotStarted?.(),
    _deps: {
      resolveApi: () => ({ base: 'https://example.invalid' }),
      sessionRuntimeState: async () => ({ runtime: false, mcp: false }),
      spawnTmux: (session, cwd, cmd, options) => spawnTmux(session, cwd, cmd, { ...options, tmuxExec }),
    },
  }))

  for (let attempt = 0; attempt < Number(process.env.ATTEMPTS || 24); attempt++) {
    await assert.rejects(wake(), error => {
      assert.match(error.message, /exists but has no live runtime; wake declined to replace it/,
        `attempt ${attempt + 1} must fail as a declined wake, not a cap refusal`)
      return true
    })
  }
  assert.deepEqual(terminated, [], 'a declined wake owns no pane, so nothing is asked to terminate')
  assert.ok(tmuxCalls.every(call => call === 'display-message'), `the live pane is never replaced or killed: ${tmuxCalls}`)

  // Both slots are still free: two independent launches fit under a cap of 2.
  const a = await gate.reserve('mint', { name: 'a' })
  const b = await gate.reserve('mint', { name: 'b' })
  await a.release()
  await b.release()
})

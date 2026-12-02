import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { launchMintProcess } from './index.mjs'

// Task fleet:8488-mx4y3fca. Agents minted before their project named a lane have
// their session in the default ~/.claude tree. `tlda agent wake <a> --center team`
// refused them ("requires a configured Claude lane"), and a plain wake billed to
// whatever token the daemon's shell exported (Max, from ~/.zshenv on the Mini)
// whatever the account switch said. Placing one on an account now moves its
// session into that account's copy of the project's lane, and resumes it there.

const SID = '0b5a1c2e-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const ENCODED_CWD = '-Users-example-work-survival'

function fixture({ switchTo = 'max' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'laneless-seat-move-'))
  const accounts = {
    claude: {
      default: { followSwitch: path.join(root, 'current') },
      values: {
        max: { configRoot: path.join(root, 'max'), token: path.join(root, 'max-token') },
        team: { configRoot: path.join(root, 'team'), token: path.join(root, 'team-token') },
      },
    },
  }
  fs.writeFileSync(path.join(root, 'current'), `${switchTo}\n`)
  fs.writeFileSync(path.join(root, 'max-token'), 'max-oauth-token\n')
  fs.writeFileSync(path.join(root, 'team-token'), 'team-oauth-token\n')
  for (const account of ['max', 'team']) fs.mkdirSync(path.join(root, account, 'math', 'claude'), { recursive: true })
  const defaultProjects = path.join(root, 'dot-claude', 'projects')
  const sessionDir = path.join(defaultProjects, ENCODED_CWD)
  fs.mkdirSync(path.join(sessionDir, SID, 'subagents'), { recursive: true })
  const sessionPath = path.join(sessionDir, `${SID}.jsonl`)
  fs.writeFileSync(sessionPath, '{"type":"user","message":{"content":"the conversation"}}\n')
  fs.writeFileSync(path.join(sessionDir, SID, 'subagents', 'a.jsonl'), '{}\n')
  return { root, accounts, defaultProjects, sessionPath, mathLane: account => path.join(root, account, 'math') }
}

function launchParams(f, { config = {}, ...overrides } = {}) {
  let spawned = null
  const params = {
    mintId: 'mint-laneless',
    fleetId: 'fleet:laneless',
    name: 'laneless',
    requestedKind: 'claude',
    kind: 'claude',
    modelSpec: { alias: 'test-claude', id: 'test-claude', harness: 'claude', provider: 'test' },
    cwd: process.cwd(),
    resumeId: SID,
    tmuxSession: 'fleet-laneless',
    exactTmuxSession: true,
    permissionGrant: { profile: 'test' },
    permissionSet: { name: 'test', operations: { read: { allow: ['cwd'], deny: [] }, write: { allow: ['cwd'], deny: [] }, spawn: { allow: [], deny: [] } } },
    acknowledgeNoSecurity: true,
    config: { accounts: f.accounts, modelSpecs: { 'test-claude': { alias: 'test-claude', id: 'test-claude', harness: 'claude' } }, ...config },
    activeEnvName: 'testing',
    machineId: 'mini',
    recordPreSpawnSession: async () => {},
    _deps: {
      resolveApi: () => 'https://example.invalid',
      resolveDnsAlias: async () => null,
      // The session is where the default tree holds it, as on the Mini.
      resolveClaudeSessionBase: () => ({
        found: { kind: 'default', name: null, agentConfigDir: null, projectsBase: f.defaultProjects, sessionPath: f.sessionPath },
        searched: [f.defaultProjects],
      }),
      spawnTmux: async (tmuxSession, cwd, cmd) => {
        const script = cmd.match(/^source '([^']+)'$/)?.[1]
        spawned = { cmd: fs.readFileSync(script, 'utf8') }
        fs.rmSync(script)
        return true
      },
    },
    ...overrides,
  }
  return { params, spawned: () => spawned }
}

// The daemon's own shell exports Max's token (~/.zshenv on the Mini).
async function withInheritedToken(run) {
  const saved = {}
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'TLDA_AGENT_CONFIG_DIR']) saved[key] = process.env[key]
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'inherited-max-token'
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.TLDA_AGENT_CONFIG_DIR
  try { return await run() } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('waking a lane-less agent onto an account moves its session into that account\'s copy of the project lane and resumes it there', async () => {
  const f = fixture()
  const { params, spawned } = launchParams(f, { config: { agentConfigDir: f.mathLane('max') }, claudeCenter: 'team' })
  const result = await withInheritedToken(() => launchMintProcess(params))
  const moved = path.join(f.mathLane('team'), 'claude', 'projects', ENCODED_CWD, `${SID}.jsonl`)
  assert.equal(fs.existsSync(f.sessionPath), false, 'one transcript, not a copy')
  assert.equal(fs.readFileSync(moved, 'utf8'), '{"type":"user","message":{"content":"the conversation"}}\n')
  assert.ok(fs.existsSync(path.join(path.dirname(moved), SID, 'subagents', 'a.jsonl')), 'the session folder moves with it')
  assert.equal(result.session_path, moved, 'recorded as the mint\'s session_path')
  assert.equal(result.session_moved_from, f.sessionPath)
  assert.match(spawned().cmd, new RegExp(`--resume '${SID}'`))
  assert.match(spawned().cmd, new RegExp(`CLAUDE_CONFIG_DIR='${f.mathLane('team')}/claude'`))
  assert.match(spawned().cmd, /CLAUDE_CODE_OAUTH_TOKEN='team-oauth-token'/)
  assert.doesNotMatch(spawned().cmd, /inherited-max-token/)
})

test('a wake without a grant takes the lane from the project as it is now, not the recipe as minted', async () => {
  const f = fixture()
  const { params, spawned } = launchParams(f, { claudeCenter: 'team', projectAgentConfigDir: f.mathLane('max') })
  const result = await withInheritedToken(() => launchMintProcess(params))
  assert.equal(result.session_path, path.join(f.mathLane('team'), 'claude', 'projects', ENCODED_CWD, `${SID}.jsonl`))
  assert.match(spawned().cmd, /CLAUDE_CODE_OAUTH_TOKEN='team-oauth-token'/)
})

test('with no lane anywhere, an account selection is refused with where the session is, and nothing moves', async () => {
  const f = fixture()
  const { params, spawned } = launchParams(f, { claudeCenter: 'team' })
  const error = await withInheritedToken(() => launchMintProcess(params)).then(() => null, e => e)
  assert.ok(error, 'expected a refusal')
  assert.equal(error.permanent, true)
  assert.match(error.message, /cannot place laneless on Claude account 'team'/)
  assert.ok(error.message.includes(f.sessionPath))
  assert.match(error.message, /names a lane \(agentConfigDir\)/)
  assert.equal(fs.existsSync(f.sessionPath), true)
  assert.equal(spawned(), null)
})

test('a plain wake of a lane-less agent stays in the default tree and bills to the account switch, not the inherited token', async () => {
  const f = fixture({ switchTo: 'team' })
  const { params, spawned } = launchParams(f)
  const result = await withInheritedToken(() => launchMintProcess(params))
  assert.equal(fs.existsSync(f.sessionPath), true, 'nothing moves without an account selection')
  assert.equal(result.session_path, f.sessionPath, 'the result names where the session is')
  assert.equal(result.session_moved_from, undefined)
  assert.doesNotMatch(spawned().cmd, /CLAUDE_CONFIG_DIR=/)
  assert.match(spawned().cmd, /CLAUDE_CODE_OAUTH_TOKEN='team-oauth-token'/)
  assert.doesNotMatch(spawned().cmd, /inherited-max-token/)
})

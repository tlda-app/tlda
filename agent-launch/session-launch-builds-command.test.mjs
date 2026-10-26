import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { spawn } from './index.mjs'

// `tlda enlist --session <id> --kind codex|claude` resumes an existing harness
// session as a fleet agent. Both launchers referred to a `requestedKind` they
// never defined, so each threw a ReferenceError before building its command.

const SESSION = '0f6c2a52-4d8e-4b8a-9d55-3f0d7c1e2b19'
const PERMISSION_SET = {
  type: 'permission-set',
  name: 'test',
  operations: { read: { allow: ['/tmp/session-launch'], deny: [] }, write: { allow: ['/tmp/session-launch'], deny: [] }, spawn: { allow: [], deny: [] } },
  rules: [],
}
const CONFIG = {
  modelSpecs: {
    codex: { alias: 'codex', id: 'gpt-5-codex', harness: 'codex' },
    sonnet: { alias: 'sonnet', id: 'claude-sonnet-4-5', harness: 'claude' },
  },
}

function launchDeps(launched) {
  return {
    resolveApi: () => 'http://127.0.0.1:1',
    ensureServer: async () => {},
    sessionHasRuntime: async () => false,
    checkFreshNameAvailable: async () => {},
    resolveDnsAlias: async () => null,
    wsReserveShell: async () => {},
    spawnTmux: async (tmuxSession, cwd, cmd) => {
      // A long command is handed to tmux as `source <private script>`.
      const script = /^source '([^']+)'$/.exec(cmd)?.[1]
      launched.push({ tmuxSession, cwd, cmd: script && existsSync(script) ? readFileSync(script, 'utf8') : cmd })
      // Nothing sources it here, so nothing else removes it.
      if (script) rmSync(script, { force: true })
      return true
    },
    injectCodexPrompt: async () => true,
  }
}

test('enlisting a Codex session builds and launches its resume command', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-launch-codex-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessionsBase = path.join(root, 'sessions', '2026', '10', '24')
  mkdirSync(sessionsBase, { recursive: true })
  writeFileSync(path.join(sessionsBase, `rollout-2026-10-24T00-00-00-${SESSION}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: SESSION, cwd: root } })}\n`)
  const launched = []
  let reservedSession = null
  const deps = launchDeps(launched)
  const spawnTmux = deps.spawnTmux
  deps.spawnTmux = async (...args) => {
    assert.equal(reservedSession, args[0], 'the cap reservation names the session before process creation')
    return spawnTmux(...args)
  }
  const params = {
    spawnMode: 'session', kind: 'codex', session: SESSION, enroll: true, agentId: 'fleet:enlisted',
    name: 'enlisted-codex', model: 'codex', cwd: root, config: CONFIG, codexSessionsBase: path.join(root, 'sessions'),
    permissionGrant: 'test', permissionSet: PERMISSION_SET,
    tmuxSocket: 'unused', _deps: deps,
    onBeforeProcessStart: ({ tmuxSession }) => { reservedSession = tmuxSession },
  }
  const result = await spawn(params)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(launched.length, 1)
  assert.match(launched[0].cmd, new RegExp(SESSION), 'the command resumes the enlisted session')
  let ownedPane = null
  await assert.rejects(spawn({
    ...params,
    _deps: { ...deps, spawnTmux: async (_session, _cwd, _cmd, options) => {
      options.report.paneId = '%99'
      throw new Error('setup failed after pane creation')
    } },
    onProcessCreated: ownership => { ownedPane = ownership },
  }), /setup failed after pane creation/)
  assert.equal(ownedPane.paneId, '%99', 'a later setup error must not lose ownership of the created pane')
  assert.equal(ownedPane.tmuxSession, reservedSession)
})

test('enlisting a Claude session builds and launches its resume command', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-launch-claude-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'projects')
  mkdirSync(path.join(projectsBase, '-work'), { recursive: true })
  writeFileSync(path.join(projectsBase, '-work', `${SESSION}.jsonl`),
    `${JSON.stringify({ type: 'user', sessionId: SESSION, cwd: root, message: { role: 'user', content: 'hi' } })}\n`)
  const launched = []
  let reservedSession = null
  const deps = launchDeps(launched)
  const spawnTmux = deps.spawnTmux
  deps.spawnTmux = async (...args) => {
    assert.equal(reservedSession, args[0], 'the cap reservation names the session before process creation')
    return spawnTmux(...args)
  }
  const result = await spawn({
    spawnMode: 'session', kind: 'claude', session: SESSION, enroll: true, agentId: 'fleet:enlisted',
    name: 'enlisted-claude', model: 'sonnet', cwd: root, config: CONFIG, claudeProjectsBase: projectsBase,
    permissionGrant: 'test', permissionSet: PERMISSION_SET,
    tmuxSocket: 'unused', _deps: deps,
    onBeforeProcessStart: ({ tmuxSession }) => { reservedSession = tmuxSession },
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(launched.length, 1)
  assert.match(launched[0].cmd, new RegExp(SESSION), 'the command resumes the enlisted session')
})

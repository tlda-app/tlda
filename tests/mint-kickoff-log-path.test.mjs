import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { launchMintProcess } from '../agent-launch/index.mjs'
import { injectCodexPrompt } from '../agent-launch/tmux.mjs'

// disk-triage (2026-12-05) failed its kickoff and left only a stage name: the
// daemon never handed launchMintProcess a log path, because `crashLogPath` also
// moves the launch onto the shell route. `kickoffLogPath` is the log alone.
test('a daemon mint records an undelivered kickoff with its pane, without changing the launch route', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kickoff-log-path-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const kickoffLogPath = path.join(dir, 'spawn-crashes', 'fleet_kick0001.log')
  let spawnOptions
  const params = {
    mintId: 'mint-kickoff-log', fleetId: 'fleet:kick0001', name: 'kickoff-log',
    kind: 'codex', requestedKind: 'codex',
    modelSpec: { alias: 'test-codex', id: 'gpt-test', harness: 'codex', provider: 'openai' },
    cwd: dir, exactTmuxSession: true, tmuxSession: 'fleet-kickoff-log',
    permissionGrant: { profile: 'test' },
    permissionSet: { name: 'test', operations: {
      read: { allow: ['cwd'], deny: [] }, write: { allow: ['cwd'], deny: [] }, spawn: { allow: [], deny: [] },
    } },
    acknowledgeNoSecurity: true, config: {}, activeEnvName: 'testing', machineId: 'testbox',
    kickoffLogPath,
    recordPreSpawnSession: async () => {},
    _deps: {
      resolveApi: () => 'https://example.invalid', resolveDnsAlias: async () => null,
      spawnTmux: async (_session, _cwd, _command, options) => { spawnOptions = options; return true },
      injectCodexPrompt: async (_session, _prompt, { report }) => {
        Object.assign(report, { stage: 'not-submitted', elapsedMs: 61234, pane: '› 💻 Call login()\n  Waiting for startup  · esc cancel' })
        return false
      },
    },
  }

  await assert.rejects(launchMintProcess(params), /kickoff was not delivered/)

  assert.equal(spawnOptions.crashLogPath, undefined, 'the kickoff log must not opt the launch into the shell route')
  const written = fs.readFileSync(kickoffLogPath, 'utf8')
  assert.match(written, /codex-kickoff-not-delivered/)
  assert.match(written, /"stage":"not-submitted"/)
  assert.match(written, /Waiting for startup/)
})

test('the daemon gives every mint and wake launch a kickoff log path', () => {
  const source = fs.readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  const calls = source.split('await launchMintProcess({').slice(1)
  assert.equal(calls.length, 2)
  for (const call of calls) assert.match(call.slice(0, 2500), /kickoffLogPath: kickoffLogPath\(/)
})

test('the recorded pane tail skips the blank rows under a fresh pane', async () => {
  const blankBelow = '\n'.repeat(30)
  const pane = `  >_ OpenAI Codex (v0.170.0)\n› Ask Codex to do anything\n  ? for shortcuts${blankBelow}`
  const report = {}
  const delivered = await injectCodexPrompt('fleet-agent', 'Call login() please.', {
    timeoutMs: 50,
    report,
    sleep: async () => {},
    // The model is still loading, so nothing is pasted; only the look is recorded.
    tmuxExec: async (_socket, command) => command === 'capture-pane' ? { stdout: pane.replace('? for shortcuts', 'model:     loading') } : { stdout: '' },
  })
  assert.equal(delivered, false)
  assert.equal(report.stage, 'model-loading')
  assert.match(report.pane, /Ask Codex to do anything/)
})

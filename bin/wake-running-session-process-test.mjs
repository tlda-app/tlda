#!/usr/bin/env node

// A wake must not start a session that is already running anywhere on the box.
// When an agent's process lives on an older tmux server whose socket file is
// gone (e.g. pid 3988), `sessionRuntimeState` on the current tmux server
// answers `runtime: false`. Before launching a harness to resume that session,
// the wake path must check live processes on the machine and refuse truthfully
// instead of starting a duplicate process.

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDaemonWakeCore } from '../daemon/wake-core.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { launchMintProcess, spawn } from '../agent-launch/index.mjs'

const root = mkdtempSync(join(tmpdir(), 'wake-running-session-test-'))
const cwd = join(root, 'workspace')
const agentConfigDir = join(root, 'configs/app')
const claudeProjectsDir = join(agentConfigDir, 'claude/projects/workspace')
mkdirSync(cwd, { recursive: true })
mkdirSync(claudeProjectsDir, { recursive: true })

const TEST_CONFIG = {
  agentConfigDir,
  modelSpecs: {
    'test-claude': { alias: 'test-claude', id: 'claude-opus-4-7', harness: 'claude', provider: 'anthropic', available: true, verified: true },
    'test-codex': { alias: 'test-codex', id: 'gpt-5.4', harness: 'codex', provider: 'openai', available: true, verified: true },
    'test-muse': { alias: 'test-muse', id: 'muse-wonder-full-1.0', harness: 'muse', provider: 'muse', available: true, verified: true },
    'test-agy': { alias: 'test-agy', id: 'gemini-4-argon', harness: 'agy', provider: 'google', available: true, verified: true },
    'test-goose': { alias: 'test-goose', id: 'goose-default', harness: 'goose', provider: 'goose', available: true, verified: true },
    bot: { alias: 'bot', id: 'bot', harness: 'bot', provider: 'bot', available: true, verified: true },
  },
  modelCatalog: { default: 'test-claude', values: {} },
}
TEST_CONFIG.modelCatalog.values = TEST_CONFIG.modelSpecs

const PERMISSION_SET = {
  name: 'test',
  operations: {
    read: { allow: ['cwd'], deny: [] },
    write: { allow: ['cwd'], deny: [] },
    spawn: { allow: [], deny: [] },
  },
}

function makeClaudeFound(sessionId) {
  const sessionPath = join(claudeProjectsDir, `${sessionId}.jsonl`)
  writeFileSync(sessionPath, '')
  return {
    found: {
      kind: 'bundle',
      name: 'app',
      agentConfigDir,
      projectsBase: join(agentConfigDir, 'claude/projects'),
      sessionPath,
    },
    searched: [join(agentConfigDir, 'claude/projects')],
  }
}

async function runWakeScenario({
  mintId,
  fleetId,
  friendlyName,
  harness,
  modelAlias,
  sessionId,
  botScript = null,
  psText,
  openFilesText = '',
}) {
  const dbPath = join(root, `mints-${mintId.replace(/[^a-z0-9_-]/gi, '_')}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sqlite`)
  const store = new MintStore(dbPath, { defaultEnvName: 'testing' })
  const originalTmux = `fleet-${friendlyName}-old`
  const spawned = []
  let preSpawnRecorded = 0
  let wakeAttempts = 0

  try {
    store.ensure(mintId)
    store.setFact(mintId, 'fleet_id', fleetId)
    store.setFact(mintId, 'friendly_name', friendlyName)
    store.setFact(mintId, 'env_name', 'testing')
    store.setFact(mintId, 'session_id', sessionId)
    store.setFact(mintId, 'launch_recipe', {
      cwd,
      kind: harness,
      model: modelAlias,
      modelSpec: TEST_CONFIG.modelSpecs[modelAlias],
      name: friendlyName,
      botScript,
      permissionGrant: 'test',
    })
    store.setFact(mintId, 'process_state', {
      harness,
      tmux_session: originalTmux,
      cwd,
      permission_grant: 'test',
    })
    store.markJoined(mintId)

    const claudeBase = harness === 'claude' ? makeClaudeFound(sessionId) : null

    const wake = createDaemonWakeCore({
      store,
      retryPolicy: () => ({ attempts: 6, delayMs: 1, confirmExisting: false }),
      // Simulate the old tmux server socket being gone: current tmux server sees no runtime.
      processAlive: async () => spawned.length > 0,
      resumeSession: async facts => launchMintProcess({
        ...facts.launchRecipe,
        config: TEST_CONFIG,
        mintId: facts.mintId,
        fleetId: facts.fleetId,
        name: facts.friendlyName,
        resumeId: facts.sessionId || facts.provisionalSessionId || null,
        resumeIdObserved: facts.sessionId != null,
        requestedKind: facts.processState?.harness || facts.launchRecipe?.kind,
        permissionGrant: { profile: 'test' },
        permissionSet: PERMISSION_SET,
        acknowledgeNoSecurity: true,
        activeEnvName: 'testing',
        machineId: 'mini',
        exactTmuxSession: true,
        recordPreSpawnSession: ({ tmuxSession, daemonKey }) => {
          preSpawnRecorded += 1
          return store.recordPreSpawnSession(facts.mintId, tmuxSession, daemonKey)
        },
        _deps: {
          resolveApi: () => 'https://example.invalid',
          resolveDnsAlias: async () => null,
          ...(claudeBase ? { resolveClaudeSessionBase: () => claudeBase } : {}),
          readProcessSnapshot: async () => psText,
          readOpenFiles: async () => openFilesText,
          injectCodexPrompt: async () => true,
          rendezvousAgyKickoff: async () => true,
          spawnTmux: async (tmuxSession, actualCwd, cmd) => {
            const script = cmd.match(/^source '([^']+)'$/)?.[1]
            if (script) rmSync(script, { force: true })
            spawned.push({ tmuxSession, cwd: actualCwd, cmd })
            return true
          },
        },
      }),
    })

    try {
      const result = await wake({
        fleet_id: fleetId,
        onLifecycleEvent: event => {
          if (event === 'wake-attempt') wakeAttempts += 1
        },
      })
      return { ok: true, result, error: null, spawned, preSpawnRecorded, wakeAttempts, storedProcess: store.get(mintId).processState }
    } catch (error) {
      return { ok: false, result: null, error, spawned, preSpawnRecorded, wakeAttempts, storedProcess: store.get(mintId).processState }
    }
  } finally {
    store.close()
    rmSync(dbPath, { force: true })
  }
}

try {
  // 1a. Claude session resumed on old tmux server (editor-lead incident: pid 23029 with --resume <sid>)
  {
    const sid = 'cd564b24-0ed0-4460-acfd-0a04f7569f61'
    const outcome = await runWakeScenario({
      mintId: 'c196be6b-4449-4138-91dc-20b9321be339',
      fleetId: 'fleet:67517f08',
      friendlyName: 'editor-lead',
      harness: 'claude',
      modelAlias: 'test-claude',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d -s fleet-first',
        '23027  3988 /bin/zsh -lc source /var/folders/xx/tlda-launch-command-1.sh',
        `23029 23027 claude --dangerously-skip-permissions --model claude-opus-4-7 --resume ${sid}`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false, 'wake must not succeed when claude --resume process is alive')
    assert.equal(outcome.error?.code, 'session-already-running', `unexpected error: ${outcome.error?.message}`)
    assert.equal(outcome.spawned.length, 0, 'wake must not launch a second claude process')
    assert.equal(outcome.preSpawnRecorded, 0, 'wake must not overwrite process_state before refusing')
    assert.equal(outcome.wakeAttempts, 1, 'permanent refusal must not retry across 6 wake attempts')
    assert.equal(outcome.error?.permanent, true)
    assert.match(outcome.error?.message || '', new RegExp(sid))
    assert.match(outcome.error?.message || '', /23029/)
  }

  // 1b. Claude session started fresh on old tmux server (app-ops incident: pid 37757 with --session-id <sid>)
  {
    const sid = '6ee5379e-3865-41da-ac24-9f369a7aa4b5'
    const outcome = await runWakeScenario({
      mintId: '52196068-632c-492c-9d47-170ca5483ffb',
      fleetId: 'fleet:8d12b7c7',
      friendlyName: 'app-pm',
      harness: 'claude',
      modelAlias: 'test-claude',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d -s fleet-first',
        '37755  3988 /bin/zsh -lc source /var/folders/xx/tlda-launch-command-2.sh',
        `37757 37755 claude --dangerously-skip-permissions --session-id '${sid}' --model claude-opus-4-7`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false, 'wake must not succeed when claude --session-id process is alive')
    assert.equal(outcome.spawned.length, 0, 'wake must not launch a second claude process for app-ops')
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', new RegExp(sid))
    assert.match(outcome.error?.message || '', /37757/)
  }

  // 2a. Codex session with `resume <sid>` in process arguments
  {
    const sid = '019a79d1-89c6-70a2-99b6-46a21bb41c13'
    const outcome = await runWakeScenario({
      mintId: 'a4bc39dd-99eb-44ab-98ef-a7725086a074',
      fleetId: 'fleet:0e7bf4fb',
      friendlyName: 'codex-resumed',
      harness: 'codex',
      modelAlias: 'test-codex',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        `18708  3988 /opt/homebrew/bin/codex --model gpt-5.4 resume ${sid}`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /18708/)
  }

  // 2b. Codex fresh-launched session identified by FLEET_MINT_ID in process arguments
  {
    const sid = '019a79d1-89c6-70a2-99b6-46a21bb41c13'
    const mintId = 'a4bc39dd-99eb-44ab-98ef-a7725086a074'
    const outcome = await runWakeScenario({
      mintId,
      fleetId: 'fleet:0e7bf4fb',
      friendlyName: 'app-interim-lead',
      harness: 'codex',
      modelAlias: 'test-codex',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        `18633  3988 /bin/zsh -lc cd /Users/skip/work/tlda && FLEET_ID='fleet:0e7bf4fb' FLEET_MINT_ID='${mintId}' /opt/homebrew/bin/codex`,
        `18708 18633 /opt/homebrew/lib/node_modules/@openai/codex/vendor/codex -c mcp_servers.tlda.env.FLEET_MINT_ID="${mintId}"`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /18708/)
  }

  // 3a. Muse resumed session with `resume <sid>` in process arguments
  {
    const sid = '01a1cda4-eaca-7171-b331-1ec7805de55b'
    const outcome = await runWakeScenario({
      mintId: 'mint-muse-resumed',
      fleetId: 'fleet:muse0001',
      friendlyName: 'muse-resumed',
      harness: 'muse',
      modelAlias: 'test-muse',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        `50761  3988 /Users/skip/.local/bin/muse-bin-1.4.14-R7309.1 --model muse-wonder-full-1.0 --yolo resume ${sid}`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /50761/)
  }

  // 3b. Muse fresh-launched session where zsh exec'd into muse and session id is open in lsof
  {
    const sid = '01a1cd9d-2375-7f10-aa68-fa6207e39335'
    const outcome = await runWakeScenario({
      mintId: 'mint-muse-fresh',
      fleetId: 'fleet:muse0002',
      friendlyName: 'muse-fresh',
      harness: 'muse',
      modelAlias: 'test-muse',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        '29753  3988 /Users/skip/.local/bin/muse-bin-1.4.14-R7309.1 --model muse-wonder-full-1.0 --yolo',
      ].join('\n'),
      openFilesText: [
        'p29753',
        `n/Users/skip/.local/share/muse/runtime/muse/sessions/${sid}.json`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /29753/)
  }

  // 4a. Agy resumed session with `--conversation <sid>` in process arguments
  {
    const sid = '453eb6d0-f657-4892-867c-e07bfa66dfc7'
    const outcome = await runWakeScenario({
      mintId: 'mint-agy-resumed',
      fleetId: 'fleet:agy00001',
      friendlyName: 'agy-resumed',
      harness: 'agy',
      modelAlias: 'test-agy',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        `25963  3988 /Users/skip/.local/bin/agy --model gemini-4-argon --conversation ${sid} --dangerously-skip-permissions`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /25963/)
  }

  // 4b. Agy fresh-launched session where zsh exec'd into agy and conversation brain dir is open in lsof
  {
    const sid = 'ade2e00a-456e-43d8-9e9b-939dfd263e51'
    const outcome = await runWakeScenario({
      mintId: 'mint-agy-fresh',
      fleetId: 'fleet:agy00002',
      friendlyName: 'agy-fresh',
      harness: 'agy',
      modelAlias: 'test-agy',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        '57239  3988 /Users/skip/.local/bin/agy --model gemini-4-argon --dangerously-skip-permissions',
      ].join('\n'),
      openFilesText: [
        'p57239',
        `n/Users/skip/.gemini/antigravity-cli/brain/${sid}/.system_generated`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /57239/)
  }

  // 5. Goose session with `--name fleet-<shortId>` in process arguments
  {
    const sid = 'goose-session-11223344'
    const outcome = await runWakeScenario({
      mintId: '11223344-5566-7788-99aa-bbccddeeff00',
      fleetId: 'fleet:11223344',
      friendlyName: 'goose-worker',
      harness: 'goose',
      modelAlias: 'test-goose',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        '61001  3988 /bin/zsh -lc FLEET_ID=fleet:11223344 FLEET_MINT_ID=11223344-5566-7788-99aa-bbccddeeff00 goose session --name fleet-11223344 --resume',
        '61002 61001 goose session --name fleet-11223344 --resume',
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /61002/)
  }

  // 6. Bot session with FLEET_MINT_ID='bot:testing:nobody' on parent shell
  {
    const sid = 'bot:testing:nobody'
    const outcome = await runWakeScenario({
      mintId: sid,
      fleetId: 'fleet:848885b2',
      friendlyName: 'nobody',
      harness: 'bot',
      modelAlias: 'bot',
      sessionId: sid,
      botScript: '/Users/skip/work/tlda-bots/nobody/nobody.mjs',
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        "45081  3988 zsh -lc FLEET_ID='fleet:848885b2' FLEET_LOCAL_ID='bot:testing:nobody' FLEET_MINT_ID='bot:testing:nobody' /opt/homebrew/bin/node /Users/skip/work/tlda-bots/nobody/nobody.mjs",
        '45234 45081 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/nobody/nobody.mjs',
      ].join('\n'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.spawned.length, 0)
    assert.equal(outcome.error?.code, 'session-already-running')
    assert.match(outcome.error?.message || '', /45234/)
  }

  // 6b. Multi-env bot guard: live `bot:live:grammar` (sharing `fleet:grammar` and `grammar-bot.mjs`)
  // must NOT block waking `bot:testing:grammar`, whereas live `bot:testing:grammar` MUST block it.
  {
    const testingSid = 'bot:testing:grammar'
    const livePsWrappedAndBare = [
      '  PID  PPID ARGS',
      ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
      "20340  3988 zsh -lc FLEET_ID='fleet:grammar' FLEET_LOCAL_ID='bot:live:grammar' FLEET_MINT_ID='bot:live:grammar' TLDA_ENV='live' FLEET_DAEMON_KEY='mini:live' /opt/homebrew/bin/node /Users/skip/work/tlda-bots/grammar/grammar-bot.mjs",
      '20349 20340 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/grammar/grammar-bot.mjs',
      '20999  3988 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/grammar/grammar-bot.mjs',
    ].join('\n')

    const crossEnvOutcome = await runWakeScenario({
      mintId: testingSid,
      fleetId: 'fleet:grammar',
      friendlyName: 'grammar',
      harness: 'bot',
      modelAlias: 'bot',
      sessionId: testingSid,
      botScript: '/Users/skip/work/tlda-bots/grammar/grammar-bot.mjs',
      psText: livePsWrappedAndBare,
      openFilesText: [
        'p20999',
        'n/Users/skip/.config/tlda/grammar.live.pid',
      ].join('\n'),
    })
    assert.equal(crossEnvOutcome.ok, true, 'live bot:live:grammar must not block waking bot:testing:grammar')
    assert.equal(crossEnvOutcome.spawned.length, 1)

    const sameEnvBareOutcome = await runWakeScenario({
      mintId: testingSid,
      fleetId: 'fleet:grammar',
      friendlyName: 'grammar',
      harness: 'bot',
      modelAlias: 'bot',
      sessionId: testingSid,
      botScript: '/Users/skip/work/tlda-bots/grammar/grammar-bot.mjs',
      psText: [
        '  PID  PPID ARGS',
        ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
        ' 4134  3988 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/grammar/grammar-bot.mjs',
      ].join('\n'),
      openFilesText: [
        'p4134',
        'n/Users/skip/.config/tlda/grammar.testing.pid',
      ].join('\n'),
    })
    assert.equal(sameEnvBareOutcome.ok, false, 'live bare bot:testing:grammar must block waking bot:testing:grammar')
    assert.equal(sameEnvBareOutcome.spawned.length, 0)
    assert.equal(sameEnvBareOutcome.error?.code, 'session-already-running')
    assert.match(sameEnvBareOutcome.error?.message || '', /4134/)
  }

  // 6c. Bot wake self-collision & sibling-bot lsof guard (2026-11-13 todd/grammar incident):
  // Concurrent `tlda agent wake bot:testing:todd`, `tlda agent wake bot:testing:grammar`,
  // `tlda bot manager`, `fleet-daemon.mjs`, and sibling bots (`chat-lint.testing.pid`)
  // must NEVER block waking a stopped `bot:testing:todd`.
  {
    const toddSid = 'bot:testing:todd'
    const toddOutcome = await runWakeScenario({
      mintId: toddSid,
      fleetId: 'fleet:todd',
      friendlyName: 'todd',
      harness: 'bot',
      modelAlias: 'bot',
      sessionId: toddSid,
      botScript: '/Users/skip/work/tlda-bots/todd/todd.mjs',
      psText: [
        '  PID  PPID ARGS',
        '53997     1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
        '70000     1 /opt/homebrew/Cellar/node/26.3.1/bin/node /opt/homebrew/bin/tlda bot manager',
        '90851 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:todd',
        '90852 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:grammar',
        '19108  3988 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/tlda-bots/lint/lint-bot.mjs',
      ].join('\n'),
      openFilesText: [
        'p53997',
        'n/Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
        'p90851',
        'n/Users/skip/work/deploy/testing-current/cli/tlda.mjs',
        'p90852',
        'n/Users/skip/work/deploy/testing-current/cli/tlda.mjs',
        'p19108',
        'n/Users/skip/.config/tlda/chat-lint.testing.pid',
        'n/Users/skip/.config/tlda/chat-lint.testing.heartbeat',
      ].join('\n'),
    })
    assert.equal(toddOutcome.ok, true, 'wake CLI, fleet-daemon, and sibling bots must not block waking stopped todd')
    assert.equal(toddOutcome.spawned.length, 1)
  }

  // 7. Control: when only other sessions or non-harness processes (e.g. grep) exist on the box, wake launches normally.
  {
    const sid = '99999999-0000-4000-8000-111111111111'
    const outcome = await runWakeScenario({
      mintId: 'dddddddd-0000-4000-8000-222222222222',
      fleetId: 'fleet:deadbeef',
      friendlyName: 'sleeping-agent',
      harness: 'claude',
      modelAlias: 'test-claude',
      sessionId: sid,
      psText: [
        '  PID  PPID ARGS',
        ` 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d -s fleet-other --resume ${sid}`,
        '23029  3988 claude --dangerously-skip-permissions --resume cd564b24-0ed0-4460-acfd-0a04f7569f61',
        `91000     1 grep ${sid}`,
      ].join('\n'),
    })
    assert.equal(outcome.ok, true, 'wake must launch when no live harness process owns the session')
    assert.equal(outcome.spawned.length, 1, 'expected exactly one launch for a stopped session')
    assert.equal(Boolean(outcome.result?.alreadyAlive), false)
  }

  // 8. spawn({ spawnMode: 'respawn' }) also refuses to launch a session with a live process on the box.
  {
    const sid = '019a79d1-89c6-70a2-99b6-46a21bb41c13'
    const mintId = 'mint-respawn-live'
    const fleetId = 'fleet:respawn1'
    const dbPath = join(root, 'respawn-live.sqlite')
    const store = new MintStore(dbPath, { defaultEnvName: 'testing' })
    let respawnSpawned = 0
    try {
      store.ensure(mintId)
      store.setFact(mintId, 'fleet_id', fleetId)
      store.setFact(mintId, 'friendly_name', 'respawn-live')
      store.setFact(mintId, 'env_name', 'testing')
      store.setFact(mintId, 'session_id', sid)
      store.updateLaunchRecipe(mintId, { kind: 'codex', model: 'test-codex', cwd })
      store.updateProcessState(mintId, {
        fleet_id: fleetId,
        local_agent_id: mintId,
        name: 'respawn-live',
        harness: 'codex',
        model: 'test-codex',
        tmuxName: 'fleet-respawn-live',
        tmux_session: 'fleet-respawn-live',
        cwd,
        permission_grant: 'test',
      })
      store.markJoined(mintId)
    } finally {
      store.close()
    }
    await assert.rejects(
      spawn({
        spawnMode: 'respawn',
        agentId: fleetId,
        model: 'test-codex',
        config: TEST_CONFIG,
        mintStorePath: dbPath,
        permissionSet: PERMISSION_SET,
        acknowledgeNoSecurity: true,
        _deps: {
          resolveApi: () => 'https://example.invalid',
          sessionRuntimeState: async () => ({ runtime: false, mcp: false }),
          resolveCodexResumeHandle: async () => ({
            ok: true,
            resumeId: sid,
            jsonlPath: join(root, `rollout-${sid}.jsonl`),
            cwd,
            source: 'test',
          }),
          readProcessSnapshot: async () => [
            '  PID  PPID ARGS',
            `18708  3988 /opt/homebrew/bin/codex --model gpt-5.4 resume ${sid}`,
          ].join('\n'),
          spawnTmux: async () => {
            respawnSpawned += 1
            return true
          },
        },
      }),
      error => error?.code === 'session-already-running' && /18708/.test(error.message),
    )
    assert.equal(respawnSpawned, 0)
  }

  console.log('wake-running-session-process-test ok')
} finally {
  rmSync(root, { recursive: true, force: true })
}

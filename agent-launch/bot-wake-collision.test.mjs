import assert from 'node:assert/strict'
import test from 'node:test'

import {
  findLiveSessionProcess,
  runtimeSessionsFromProcessList,
  runtimeStateFromProcessList,
} from './tmux.mjs'

test('findLiveSessionProcess ignores wake CLI, bot manager, fleet-daemon, and sibling testing bots when todd is stopped', async () => {
  const psText = [
    '  PID  PPID ARGS',
    '53997     1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
    '70000     1 /opt/homebrew/Cellar/node/26.3.1/bin/node /opt/homebrew/bin/tlda bot manager',
    '90851 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:todd',
    '90852 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:grammar',
    '29352 29177 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/mcp-server/index.mjs',
    '29353 29177 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-releases/49b9de70eb86c7f5efb5342268aa1fb40bc3d268/node_modules/@playwright/mcp/cli.js --browser chromium',
    '19108  3988 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/tlda-bots/lint/lint-bot.mjs',
    '22100  3988 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/tlda-bots/dev/dev-bot.mjs',
  ].join('\n')

  const openFilesText = [
    'p53997',
    'n/Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
    'p90851',
    'n/Users/skip/work/deploy/testing-current/cli/tlda.mjs',
    'p90852',
    'n/Users/skip/work/deploy/testing-current/cli/tlda.mjs',
    'p19108',
    'n/Users/skip/.config/tlda/chat-lint.testing.pid',
    'n/Users/skip/.config/tlda/chat-lint.testing.heartbeat',
    'p22100',
    'n/Users/skip/.config/tlda/dev.testing.pid',
    'n/Users/skip/.config/tlda/dev.testing.heartbeat',
  ].join('\n')

  const match = await findLiveSessionProcess({
    harness: 'bot',
    sessionId: 'bot:testing:todd',
    mintId: 'bot:testing:todd',
    fleetId: 'fleet:todd',
    envName: 'testing',
    daemonKey: 'mini:testing',
    botScript: '/Users/skip/work/tlda-bots/todd/todd.mjs',
    botPidFile: '/Users/skip/.config/tlda/todd.testing.pid',
    botHeartbeatFile: '/Users/skip/.config/tlda/todd.testing.heartbeat',
    excludePid: 99999,
    readProcessSnapshot: async () => psText,
    readOpenFiles: async () => openFilesText,
  })

  assert.equal(match, null)
})

test('counterfactual: findLiveSessionProcess still detects a live todd process by mint-id or open pidfile', async () => {
  const basePs = [
    '  PID  PPID ARGS',
    ' 3988     1 /opt/homebrew/opt/tmux/bin/tmux -L tlda-fleet new-session -d',
    '19108  3988 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/tlda-bots/lint/lint-bot.mjs',
  ]

  const wrappedMatch = await findLiveSessionProcess({
    harness: 'bot',
    sessionId: 'bot:testing:todd',
    mintId: 'bot:testing:todd',
    fleetId: 'fleet:todd',
    envName: 'testing',
    daemonKey: 'mini:testing',
    botScript: '/Users/skip/work/tlda-bots/todd/todd.mjs',
    botPidFile: '/Users/skip/.config/tlda/todd.testing.pid',
    botHeartbeatFile: '/Users/skip/.config/tlda/todd.testing.heartbeat',
    excludePid: 99999,
    readProcessSnapshot: async () => [
      ...basePs,
      "44100  3988 zsh -lc FLEET_ID='fleet:todd' FLEET_LOCAL_ID='bot:testing:todd' FLEET_MINT_ID='bot:testing:todd' TLDA_ENV='testing' /opt/homebrew/bin/node /Users/skip/work/tlda-bots/todd/todd.mjs",
      '44101 44100 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/todd/todd.mjs',
    ].join('\n'),
    readOpenFiles: async () => '',
  })
  assert.deepEqual(wrappedMatch, {
    pid: '44101',
    args: '/opt/homebrew/bin/node /Users/skip/work/tlda-bots/todd/todd.mjs',
    matchedBy: 'mint-id',
  })

  const bareMatch = await findLiveSessionProcess({
    harness: 'bot',
    sessionId: 'bot:testing:todd',
    mintId: 'bot:testing:todd',
    fleetId: 'fleet:todd',
    envName: 'testing',
    daemonKey: 'mini:testing',
    botScript: '/Users/skip/work/tlda-bots/todd/todd.mjs',
    excludePid: 99999,
    readProcessSnapshot: async () => [
      ...basePs,
      '44200  3988 /opt/homebrew/bin/node /Users/skip/work/tlda-bots/todd/todd.mjs',
    ].join('\n'),
    readOpenFiles: async () => [
      'p19108',
      'n/Users/skip/.config/tlda/chat-lint.testing.pid',
      'p44200',
      'n/Users/skip/.config/tlda/todd.testing.pid',
    ].join('\n'),
  })
  assert.deepEqual(bareMatch, {
    pid: '44200',
    args: '/opt/homebrew/bin/node /Users/skip/work/tlda-bots/todd/todd.mjs',
    matchedBy: 'open-file',
  })
})

test('live claude, codex, and agy processes with mcp-server/playwright/tlda flag args are classified as harnesses, while fleet-jsonl-ingester is rejected', async () => {
  const codexLauncherArgs =
    'node /opt/homebrew/bin/codex --no-alt-screen -c check_for_update_on_startup=false -c projects."/Users/skip/work/tlda".trust_level="trusted" -c mcp_servers.tlda.args=["/Users/skip/work/deploy/testing-current/mcp-server/index.mjs"] -c mcp_servers.tlda.env.FLEET_ID="fleet:4cc1210b" -c mcp_servers.tlda.env.FLEET_MINT_ID="mint-codex-21556"'
  const codexBinaryArgs =
    '/opt/homebrew/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex --no-alt-screen -c check_for_update_on_startup=false -c projects."/Users/skip/work/tlda".trust_level="trusted" -c mcp_servers.tlda.args=["/Users/skip/work/deploy/testing-current/mcp-server/index.mjs"] -c mcp_servers.tlda.env.FLEET_ID="fleet:4cc1210b" -c mcp_servers.tlda.env.FLEET_MINT_ID="mint-codex-21556"'
  const claudeArgs =
    'claude --settings {"hooks":{"UserPromptSubmit":[{"matcher":"","hooks":[{"type":"command","command":"curl https://tlda.cormorant-matrix.ts.net/api/fleet/agent-hook?agent=fleet%3A3cbcd7b3"}]}]}} --dangerously-load-development-channels server:tlda --dangerously-skip-permissions --mcp-config {"mcpServers":{"tlda":{"type":"stdio","command":"/opt/homebrew/Cellar/node/26.3.1/bin/node","args":["/Users/skip/work/deploy/testing-current/mcp-server/index.mjs"]},"playwright":{"type":"stdio","command":"/opt/homebrew/Cellar/node/26.3.1/bin/node","args":["/Users/skip/work/deploy/testing-releases/7219bcc272b186f7c2d628befaedbb56b60add77/node_modules/@playwright/mcp/cli.js","--browser","chromium"]}}} --session-id c916108e-d142-41cc-89df-ec2bbd2d79e7 --model claude-fable-5-2'
  const agyArgs =
    '/Users/skip/.local/bin/agy --model gemini-4-carbon --effort high --add-dir /Users/skip/work/tlda --conversation 92577f24-1b15-4c61-bd09-20c70aff339d --prompt-interactive [tlda-agent:fleet:daac9052] --dangerously-skip-permissions'
  const ingesterArgs =
    '/opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-releases/7219bcc272b186f7c2d628befaedbb56b60add77/bin/fleet-jsonl-ingester.mjs'

  const psText = [
    '  PID  PPID ARGS',
    '53997     1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
    `54272 53997 ${ingesterArgs}`,
    '21500  3988 /bin/zsh -lc codex',
    `21555 21500 ${codexLauncherArgs}`,
    `21556 21555 ${codexBinaryArgs}`,
    '50810  3988 /bin/zsh -lc claude',
    `50900 50810 ${claudeArgs}`,
    '51921 50900 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/mcp-server/index.mjs',
    '51922 50900 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-releases/7219bcc272b186f7c2d628befaedbb56b60add77/node_modules/@playwright/mcp/cli.js --browser chromium',
    '56100  3988 /bin/zsh -lc agy',
    `56148 56100 ${agyArgs}`,
  ].join('\n')

  const paneText = [
    'fleet-codex\t0\t21500\t%10',
    'fleet-claude\t0\t50810\t%11',
    'fleet-agy\t0\t56100\t%12',
    'fleet-ingester-only\t0\t54272\t%13',
  ].join('\n')

  const sessions = runtimeSessionsFromProcessList(paneText, psText)
  assert.deepEqual(sessions.names, ['fleet-codex', 'fleet-claude', 'fleet-agy'])
  assert.equal(runtimeStateFromProcessList(['21500'], psText).runtime, true)
  assert.equal(runtimeStateFromProcessList(['50810'], psText).runtime, true)
  assert.equal(runtimeStateFromProcessList(['56100'], psText).runtime, true)
  assert.equal(runtimeStateFromProcessList(['54272'], psText).runtime, false)

  // Without explicit harness, findLiveSessionProcess still finds codex, claude, and agy
  // and never matches fleet-jsonl-ingester.mjs even if ingester has the jsonl file open in lsof.
  const codexMatch = await findLiveSessionProcess({
    fleetId: 'fleet:4cc1210b',
    mintId: 'mint-codex-21556',
    sessionId: '019a79d1-89c6-70a2-99b6-46a21bb41c13',
    excludePid: 99999,
    readProcessSnapshot: async () => psText,
    readOpenFiles: async () => '',
  })
  assert.equal(codexMatch?.pid, '21555')
  assert.equal(codexMatch?.matchedBy, 'mint-id')

  const claudeMatch = await findLiveSessionProcess({
    fleetId: 'fleet:3cbcd7b3',
    sessionId: 'c916108e-d142-41cc-89df-ec2bbd2d79e7',
    excludePid: 99999,
    readProcessSnapshot: async () => psText,
    readOpenFiles: async () => [
      'p54272',
      'n/Users/skip/.tlda/configs/app/claude/projects/work/c916108e-d142-41cc-89df-ec2bbd2d79e7.jsonl',
    ].join('\n'),
  })
  assert.equal(claudeMatch?.pid, '50900')
  assert.equal(claudeMatch?.matchedBy, 'session-id')

  const agyMatch = await findLiveSessionProcess({
    fleetId: 'fleet:daac9052',
    sessionId: '92577f24-1b15-4c61-bd09-20c70aff339d',
    excludePid: 99999,
    readProcessSnapshot: async () => psText,
    readOpenFiles: async () => '',
  })
  assert.equal(agyMatch?.pid, '56148')
  assert.equal(agyMatch?.matchedBy, 'session-id')

  const stoppedMatchWithIngesterOpen = await findLiveSessionProcess({
    fleetId: 'fleet:dead0001',
    sessionId: 'dead0001-0000-4000-8000-000000000001',
    excludePid: 99999,
    readProcessSnapshot: async () => psText,
    readOpenFiles: async () => [
      'p54272',
      'n/Users/skip/.tlda/configs/app/claude/projects/work/dead0001-0000-4000-8000-000000000001.jsonl',
    ].join('\n'),
  })
  assert.equal(stoppedMatchWithIngesterOpen, null)
})

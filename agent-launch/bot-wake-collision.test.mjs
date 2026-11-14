import assert from 'node:assert/strict'
import test from 'node:test'

import { findLiveSessionProcess } from './tmux.mjs'

test('findLiveSessionProcess ignores wake CLI, bot manager, fleet-daemon, and sibling testing bots when todd is stopped', async () => {
  const psText = [
    '  PID  PPID ARGS',
    '53997     1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs',
    '70000     1 /opt/homebrew/Cellar/node/26.3.1/bin/node /opt/homebrew/bin/tlda bot manager',
    '90851 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:todd',
    '90852 70000 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/cli/tlda.mjs agent wake bot:testing:grammar',
    '29352 29177 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-current/mcp-server/index.mjs',
    '29353 29177 /opt/homebrew/Cellar/node/26.3.1/bin/node /Users/skip/work/deploy/testing-releases/501d3d0f0dfed9d14e3f96adf2fc8f7d98eabd33/node_modules/@playwright/mcp/cli.js --browser chromium',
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

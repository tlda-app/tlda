import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createJsonlIngestor } from './jsonl-ingestor.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// Fleet Claude agents run with CLAUDE_CONFIG_DIR=<lane>/claude, so a native
// subagent's transcript is written under the lane, not ~/.claude/projects.
// With no configured roots the daemon must still discover it.
test('a live native Claude subagent under a lane config directory is registered with its parent; a finished one is not', async t => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-lane-roots-'))
  const previousHome = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    process.env.HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })
  const configDir = join(home, 'config')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true })
  const parentSession = '11111111-2222-4333-8444-555555555555'
  const subagentDir = join(home, '.tlda', 'configs-team', 'app', 'claude', 'projects', '-Users-you-work-tlda', parentSession, 'subagents')
  mkdirSync(subagentDir, { recursive: true })
  const subagent = agentId => `${JSON.stringify({
    isSidechain: true, agentId, sessionId: parentSession, type: 'user', uuid: `${agentId}-1`,
    message: { role: 'user', content: 'Survey the directory' },
  })}\n`
  writeFileSync(join(subagentDir, 'agent-a0123456789abcdef.jsonl'), subagent('a0123456789abcdef'))
  // A finished child, last written an hour ago, is left alone.
  const finished = join(subagentDir, 'agent-afedcba9876543210.jsonl')
  writeFileSync(finished, subagent('afedcba9876543210'))
  const anHourAgo = new Date(Date.now() - 60 * 60 * 1000)
  utimesSync(finished, anHourAgo, anHourAgo)
  writeFileSync(join(configDir, 'cursors.json'), JSON.stringify({
    [parentSession]: { offset: 0, owner: { state: 'mine', daemon_key: 'mini:default', fleet_id: 'fleet:lane-parent' } },
  }))

  const observed = []
  const ingestor = createJsonlIngestor({
    configDir,
    cursorsFile: join(configDir, 'cursors.json'),
    projectsDir: join(home, '.claude', 'projects'),
    daemonDir: here,
    log: { info() {}, warn() {}, error() {} },
    sendMsg() {},
    sendMsgWithReply: async message => {
      observed.push(message)
      return { ok: true, agent: { id: 'fleet:lane-child', parent_agent_id: 'fleet:lane-parent' } }
    },
    isConnected: () => true,
    isServerReady: () => true,
    getAgents: () => [],
    listSessions: async () => ({ sessions: [] }),
    selectAgentKind: async agent => agent.runtimeKind || agent.metadata?.kind,
    harnessAdapters: { claude: { activity: { kind: 'claude', terminalChat: false, backfillSearch: false, usesClaudeSessionIds: true } } },
    bufferActivity() {},
    extractActivityEvents() { return [] },
    machineId: 'mini',
    envName: 'default',
    daemonKey: 'mini:default',
    forkProcess() {
      const child = new EventEmitter()
      child.send = () => {}
      child.kill = () => child.emit('exit', 0, null)
      return child
    },
    watchTree() {
      const watcher = new EventEmitter()
      watcher.close = () => {}
      return watcher
    },
    random: () => 0,
  })
  t.after(() => ingestor.shutdown())

  await ingestor.sync([])
  const registrations = observed.filter(message => message.type === 'subagent-observed')
  assert.equal(registrations.length, 1, JSON.stringify(observed))
  assert.equal(registrations[0].parent_agent_id, 'fleet:lane-parent')
})

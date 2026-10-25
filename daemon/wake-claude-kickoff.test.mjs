import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createDaemonWakeCore } from './wake-core.mjs'
import { createAssertKickoffDelivered } from './kickoff-delivered.mjs'
import { launchMintProcess } from '../agent-launch/index.mjs'
import { injectClaudePrompt } from '../agent-launch/tmux.mjs'
import { markMcpToolsListed } from '../shared/mcp-ready.mjs'

// Claude's composer as Claude draws it: a box of rules with the footer below.
const RULE = '─'.repeat(40)
const claudePane = (composer = '') => `${RULE}\n❯ ${composer}\n${RULE}\n  ? for shortcuts\n`

// The lifecycle wake of a hibernating Claude agent: rpcWake -> the daemon wake
// core -> resumeSession -> launchMintProcess. The kickoff is typed only once
// the resumed session's own MCP has listed its tools; it is not on the command
// line. Real wake core, launcher and injector; tmux, the pane identity, the
// session mark and the runtime stop are stubbed, as is the reservation.

const SESSION = '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a'
const PERMISSION_SET = {
  type: 'permission-set',
  name: 'test',
  operations: { read: { allow: ['/tmp/wake-kickoff'], deny: [] }, write: { allow: ['/tmp/wake-kickoff'], deny: [] }, spawn: { allow: [], deny: [] } },
  rules: [],
}
const CONFIG = { modelSpecs: { sonnet: { alias: 'sonnet', id: 'claude-sonnet-4-5', harness: 'claude' } } }
const KICKOFF = /Call login\(\)/

function seat(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'wake-claude-kickoff-'))
  t.after(() => {
    for (const launch of state.launches) if (launch.readyFile) rmSync(launch.readyFile, { force: true })
    rmSync(root, { recursive: true, force: true })
  })
  const projectsBase = path.join(root, 'claude', 'projects')
  mkdirSync(path.join(projectsBase, '-work'), { recursive: true })
  const state = {
    root, projectsBase, launches: [], typed: [], composer: '', live: false, mark: null, stops: [], stopResult: null, toolsListed: true, polls: 0,
  }
  const deps = {
    resolveApi: () => 'http://127.0.0.1:1',
    resolveDnsAlias: async () => null,
    resolveClaudeSessionBase: () => ({ found: { projectsBase, agentConfigDir: root, kind: 'default', name: 'default' }, searched: [projectsBase] }),
    recordPreSpawnSession: async () => {},
    spawnTmux: async (tmuxSession, cwd, cmd, options) => {
      const script = /^source '([^']+)'$/.exec(cmd)?.[1]
      const text = script && existsSync(script) ? readFileSync(script, 'utf8') : cmd
      if (script) rmSync(script, { force: true })
      state.launches.push({ tmuxSession, text, markPending: options.markPending === true, autoDismiss: options.autoDismiss, readyFile: /FLEET_MCP_READY_FILE='([^']+)'/.exec(text)?.[1] || null })
      if (options.report) options.report.paneId = `%${state.launches.length}`
      state.live = true
      state.mark = options.markPending ? 'pending' : null
      state.composer = ''
      return true
    },
    captureSessionRuntime: async (session, paneId) => ({ session, sessionId: `$${state.launches.length}`, paneId, panePid: 900, panePidStart: 'start' }),
    setKickoffMark: async (_owned, value) => { state.mark = value },
    stopSessionRuntime: async (owned) => {
      state.stops.push(owned.paneId)
      const result = state.stopResult || { stopped: true, pids: [900], remaining: [] }
      if (result.stopped) {
        state.live = false
        state.mark = null
      }
      return result
    },
    injectClaudePrompt: (session, prompt, options) => injectClaudePrompt(session, prompt, {
      ...options,
      timeoutMs: 400,
      dialogGraceMs: 0,
      sleep: async () => {},
      // The owned pane, as tmux and ps describe it while it is still this launch's.
      listProcesses: async () => '900 1 start\n',
      tmuxExec: async (_socket, command, ...args) => {
        assert.equal(args[args.indexOf('-t') + 1], options.owned.paneId, `${command} goes to the pane this launch started`)
        if (command === 'display-message') return { stdout: `${options.owned.sessionId} ${options.owned.paneId} 900\n` }
        if (command === 'capture-pane') {
          state.polls += 1
          // The MCP lists its tools a few polls after the prompt is up.
          if (state.toolsListed && state.polls === 5) {
            assert.equal(state.typed.some(keys => KICKOFF.test(keys)), false, 'nothing typed before the tools were listed')
            markMcpToolsListed(state.launches.at(-1).readyFile)
          }
          return { stdout: claudePane(state.composer) }
        }
        const keys = args.at(-1)
        state.typed.push(keys)
        if (keys === 'C-u' || keys === 'Enter') state.composer = ''
        else state.composer += keys
        return { stdout: '' }
      },
    }),
  }
  const facts = {
    mintId: 'local:sleeper', fleetId: 'fleet:sleeper', friendlyName: 'sleeper', sessionId: SESSION, joinedAt: '2026-10-24T00:00:00Z',
    launchRecipe: { kind: 'claude', model: 'sonnet', cwd: root, config: CONFIG, permissionGrant: 'test', permissionSet: PERMISSION_SET },
    processState: { tmux_session: 'fleet-sleeper', harness: 'claude' },
  }
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts, updateProcessState: (_mintId, processState) => ({ ...facts, processState }) },
    processAlive: async () => state.live,
    retryPolicy: () => ({ attempts: 6, delayMs: 0 }),
    assertKickoffDelivered: createAssertKickoffDelivered({ readKickoffMark: async () => state.mark }),
    resumeSession: async (wakeFacts) => {
      state.resumes = (state.resumes || 0) + 1
      return await launchMintProcess({
        ...wakeFacts.launchRecipe,
        mintId: wakeFacts.mintId,
        fleetId: wakeFacts.fleetId,
        name: wakeFacts.friendlyName,
        resumeId: wakeFacts.sessionId,
        requestedKind: 'claude',
        tmuxSocket: 'wake-test',
        exactTmuxSession: true,
        _deps: deps,
      })
    },
  })
  return { state, wake }
}

test('a lifecycle wake types the kickoff once the resumed MCP has listed its tools, not on the command line', async (t) => {
  const { state, wake } = seat(t)
  const woken = await wake({ fleet_id: 'fleet:sleeper' })
  assert.equal(woken.ok, true)
  const [launch] = state.launches
  assert.ok(launch.readyFile, 'the resumed Claude and its MCP get this launch\'s readiness file')
  assert.doesNotMatch(launch.text, KICKOFF, 'the kickoff is not on the command line')
  assert.equal(woken.kickoff, 'delivered')
  assert.match(launch.text, new RegExp(`--resume\\s+'?${SESSION}`))
  assert.equal(launch.markPending, true, 'the wake asks for the mark before Claude starts')
  assert.equal(launch.autoDismiss, false, 'the kickoff injector is the only thing answering startup dialogs')
  assert.equal(state.typed.filter(keys => KICKOFF.test(keys)).length, 1)
  assert.equal(state.mark, null, 'the mark is cleared once delivered')
})

test('a wake whose MCP never lists its tools stops the runtime and fails, after one attempt', async (t) => {
  const { state, wake } = seat(t)
  state.toolsListed = false
  await assert.rejects(wake({ fleet_id: 'fleet:sleeper' }),
    (error) => error.kickoffNotDelivered === true && error.detail?.stage === 'mcp-tools-not-listed' && /was stopped/.test(error.message))
  assert.equal(state.resumes, 1, 'not retried: another attempt waits out the same gate')
  assert.deepEqual(state.stops, ['%1'])
  assert.equal(state.typed.some(keys => KICKOFF.test(keys)), false)
  assert.equal(state.live, false)
})

test('a runtime left by a failed stop is refused by the next wake, not reported awake', async (t) => {
  const { state, wake } = seat(t)
  state.toolsListed = false
  state.stopResult = { stopped: false, pids: [900], remaining: [900], error: 'tmux kill-pane -t %1 failed: no server' }
  await assert.rejects(wake({ fleet_id: 'fleet:sleeper' }), (error) => error.kickoffNotDelivered === true && error.detail?.stopped === false)
  assert.equal(state.live, true)
  await assert.rejects(wake({ fleet_id: 'fleet:sleeper' }),
    /the launch that started the Claude runtime in fleet-sleeper has not delivered its kickoff; runtime still present/)
  assert.equal(state.typed.some(keys => KICKOFF.test(keys)), false, 'and nothing typed')
})

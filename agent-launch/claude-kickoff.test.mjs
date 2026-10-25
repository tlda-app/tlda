import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { spawn } from './index.mjs'
import { injectClaudePrompt } from './tmux.mjs'
import { markMcpToolsListed } from '../shared/mcp-ready.mjs'

// Claude's composer as Claude draws it: a box of rules with the footer below.
const RULE = '─'.repeat(40)
const claudePane = (composer = '') => `${RULE}\n❯ ${composer}\n${RULE}\n  ? for shortcuts\n`

// The kickoff of a resumed Claude waits for this launch's own MCP to list its
// tools (shared/mcp-ready.mjs). A kickoff definitely not typed stops the
// runtime the launch started and fails the wake; one typed but unconfirmed is
// left alone. These run the real session-mode launcher and the real injector;
// tmux, the reservation and the runtime stop are stubbed.

const PERMISSION_SET = {
  type: 'permission-set',
  name: 'test',
  operations: { read: { allow: ['/tmp/kickoff-test'], deny: [] }, write: { allow: ['/tmp/kickoff-test'], deny: [] }, spawn: { allow: [], deny: [] } },
  rules: [],
}
const CONFIG = { modelSpecs: { sonnet: { alias: 'sonnet', id: 'claude-sonnet-4-5', harness: 'claude' } } }

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-kickoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'projects')
  mkdirSync(path.join(projectsBase, '-work'), { recursive: true })
  return { root, projectsBase }
}

function writeSession(projectsBase, sessionId, cwd) {
  writeFileSync(path.join(projectsBase, '-work', `${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'user', sessionId, cwd, message: { role: 'user', content: 'hi' } })}\n`)
}

// One machine's tmux, per socket: what each pane shows, what was typed into
// it, and which launches started there. `onCapture` lets a test act while the
// injector is looking at a pane.
function machine(t) {
  const sockets = new Map()
  t.after(() => {
    for (const state of sockets.values()) for (const launch of state.launches) if (launch.readyFile) rmSync(launch.readyFile, { force: true })
  })
  const socket = (name) => {
    if (!sockets.has(name)) sockets.set(name, { typed: [], launches: [], live: false, stops: [], stopResult: null, mark: null, markFails: false, onCapture: null, composer: '', captureFailsAfterEnter: false, sendFails: false, entered: false })
    return sockets.get(name)
  }
  return {
    socket,
    deps(name) {
      const state = socket(name)
      return {
        resolveApi: () => 'http://127.0.0.1:1',
        ensureServer: async () => {},
        sessionHasRuntime: async () => state.live,
        checkFreshNameAvailable: async () => {},
        resolveDnsAlias: async () => null,
        wsReserveShell: async () => {},
        captureSessionRuntime: async (session, paneId) => {
          assert.equal(paneId, `%${state.launches.length}`, 'ownership is the pane the spawn reported')
          return { session, sessionId: `$${state.launches.length}`, paneId, panePid: 900, panePidStart: 'start' }
        },
        describeSessionRuntime: async (session) => ({ session, sessionId: `$${state.launches.length}`, paneId: `%${state.launches.length}`, panePid: 900 }),
        setKickoffMark: async (_owned, value) => {
          if (state.markFails) throw new Error('no server running on /tmp/tmux-0/a')
          state.mark = value
        },
        readKickoffMark: async () => state.mark,
        stopSessionRuntime: async (owned) => {
          state.stops.push(owned.sessionId)
          const result = state.stopResult || { stopped: true, pids: [900, 901], remaining: [] }
          if (result.stopped) {
            state.live = false
            state.mark = null
          }
          return result
        },
        spawnTmux: async (tmuxSession, cwd, cmd, options) => {
          assert.equal(options.markPending, true, 'a Claude kickoff launch asks for the mark first')
          assert.equal(options.autoDismiss, false, 'the kickoff injector is the only thing answering startup dialogs')
          // As spawnTmux: the mark is set before the command starts, or
          // nothing starts.
          if (state.markFails) {
            const error = new Error(`nothing was launched in ${tmuxSession}: @tlda-kickoff=pending could not be set on $9 (no server running on /tmp/tmux-0/a)`)
            error.kickoffMarkFailed = true
            throw error
          }
          const script = /^source '([^']+)'$/.exec(cmd)?.[1]
          const text = script && existsSync(script) ? readFileSync(script, 'utf8') : cmd
          if (script) rmSync(script, { force: true })
          state.launches.push({ tmuxSession, readyFile: /FLEET_MCP_READY_FILE='([^']+)'/.exec(text)?.[1] || null })
          options.report.paneId = `%${state.launches.length}`
          state.live = true
          state.mark = 'pending'
          state.composer = ''
          state.entered = false
          return true
        },
        injectClaudePrompt: (session, prompt, options) => injectClaudePrompt(session, prompt, {
          ...options,
          timeoutMs: 400,
          dialogGraceMs: 0,
          sleep: async () => {},
          // The owned pane, as tmux and ps describe it while it is still this launch's.
          listProcesses: async () => '900 1 start\n',
          // Claude's composer: typed text sits after the prompt until Enter
          // submits it.
          tmuxExec: async (_socket, command, ...args) => {
            assert.equal(args[args.indexOf('-t') + 1], options.owned.paneId, `${command} goes to the pane this launch started`)
            if (command === 'display-message') return { stdout: `${options.owned.sessionId} ${options.owned.paneId} 900\n` }
            if (command === 'capture-pane') {
              state.onCapture?.()
              if (state.captureFailsAfterEnter && state.entered) throw new Error('capture failed')
              return { stdout: claudePane(state.composer) }
            }
            const keys = args.at(-1)
            if (state.sendFails && keys !== 'C-u') throw new Error('server exited unexpectedly')
            state.typed.push(keys)
            if (keys === 'C-u') state.composer = ''
            else if (keys === 'Enter') {
              state.entered = true
              state.composer = ''
            } else state.composer += keys
            await new Promise((resolve) => setImmediate(resolve))
            return { stdout: '' }
          },
        }),
      }
    },
  }
}

const enlist = (fx, { sessionId, socket, deps }) => spawn({
  spawnMode: 'session', kind: 'claude', session: sessionId, enroll: true, agentId: `fleet:${sessionId.slice(0, 8)}`,
  name: 'enlisted', model: 'sonnet', cwd: fx.root, config: CONFIG, claudeProjectsBase: fx.projectsBase,
  permissionGrant: 'test', permissionSet: PERMISSION_SET, tmuxSocket: socket, _deps: deps,
})

const KICKOFF = /Call login\(\)/

test('a launch on another tmux socket cannot satisfy this launch\'s gate', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  writeSession(fx.projectsBase, '11111111-1111-4111-8111-111111111111', fx.root)
  writeSession(fx.projectsBase, '22222222-2222-4222-8222-222222222222', fx.root)
  // Socket a: the same session name; its MCP lists its tools in time.
  box.socket('a').onCapture = () => markMcpToolsListed(box.socket('a').launches[0].readyFile)
  const first = await enlist(fx, { sessionId: '11111111-1111-4111-8111-111111111111', socket: 'a', deps: box.deps('a') })
  assert.equal(first.ok, true)
  // Socket b: its MCP never lists; socket a's MCP lists again meanwhile.
  box.socket('b').onCapture = () => markMcpToolsListed(box.socket('a').launches[0].readyFile)
  await assert.rejects(
    enlist(fx, { sessionId: '22222222-2222-4222-8222-222222222222', socket: 'b', deps: box.deps('b') }),
    (error) => error.detail?.stage === 'mcp-tools-not-listed',
  )
  assert.notEqual(box.socket('a').launches[0].readyFile, box.socket('b').launches[0].readyFile)
  assert.equal(box.socket('b').typed.some((keys) => KICKOFF.test(keys)), false, 'nothing typed into a session whose own MCP never listed')
})

test('a late record from an earlier MCP of the same session cannot satisfy a new launch', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '33333333-3333-4333-8333-333333333333'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  // Generation 1 times out and is stopped.
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }), (error) => error.detail?.stage === 'mcp-tools-not-listed')
  // Generation 2: the old MCP's listing lands while the new launch waits.
  seat.onCapture = () => markMcpToolsListed(seat.launches[0].readyFile)
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }), (error) => error.detail?.stage === 'mcp-tools-not-listed')
  assert.equal(seat.typed.some((keys) => KICKOFF.test(keys)), false, 'the earlier generation\'s record did not release the kickoff')
})

const typedKickoffs = (seat) => seat.typed.filter((keys) => KICKOFF.test(keys)).length

test('tools never listed: the runtime is stopped, the wake fails, and the next wake starts it and delivers', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '44444444-4444-4444-8444-444444444444'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.stage === 'mcp-tools-not-listed' && error.detail.stopped === true && /was stopped \(pane %1, pids 900, 901 gone\); the next wake starts it again/.test(error.message))
  assert.deepEqual(seat.stops, ['$1'], 'the runtime this launch started was stopped')
  assert.equal(typedKickoffs(seat), 0)

  // The next wake finds no runtime and launches again; this MCP lists in time.
  seat.onCapture = () => markMcpToolsListed(seat.launches[1].readyFile)
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') })
  assert.equal(woken.ok, true)
  assert.equal(woken.kickoff, 'delivered')
  assert.equal(seat.launches.length, 2, 'a second launch, not a reuse')
  assert.equal(typedKickoffs(seat), 1)
})

test('input that is not startup residue fails the wake but leaves the runtime and its mark alone', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '99999999-9999-4999-8999-999999999999'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  const draft = 'a draft a person is writing'
  seat.onCapture = () => {
    markMcpToolsListed(seat.launches[0].readyFile)
    seat.composer = draft
  }
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.stage === 'composer-occupied' && error.detail.stopped === false && error.kickoffNotDelivered === true
      && /held 27 characters that are not startup residue/.test(error.message) && !error.message.includes(draft))
  assert.deepEqual(seat.stops, [], 'the runtime holding the input was not stopped')
  assert.equal(seat.mark, 'pending', 'its session still says the kickoff is undelivered')
  assert.deepEqual(seat.typed, [], 'nothing at all was sent to the pane')

  // A later wake finds that runtime still there and refuses it, truthfully.
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.kickoff === 'pending' && /has not delivered its kickoff/.test(error.message))
  assert.deepEqual(seat.typed, [])
  assert.equal(seat.launches.length, 1, 'no second launch over it')
})

test('a stop that leaves processes behind fails the wake naming them', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '55555555-5555-4555-8555-555555555555'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.stopResult = { stopped: false, pids: [900, 901], remaining: [901], error: 'tmux kill-session failed: no server' }
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.stopped === false && /pids 901 still running \(tmux kill-session failed: no server\)/.test(error.message))

  // The runtime is still there; the next wake does not call it awake.
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.kickoff === 'pending' && /has not delivered its kickoff; runtime still present: \{"session":"fleet-enlisted","sessionId":"\$1"/.test(error.message))
  assert.equal(typedKickoffs(seat), 0, 'and types nothing')
})

test('a stop refused for a replaced seat fails the wake with what was found', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '57575757-5757-4757-8757-575757575757'
  writeSession(fx.projectsBase, sessionId, fx.root)
  box.socket('a').stopResult = { stopped: false, refused: true, pids: [], remaining: [], error: 'pane %1 no longer holds the runtime this launch started (session $1, pid 900 started start)', found: { sessionId: '$4', paneId: '%1', panePid: 950 } }
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.refused === true && /The runtime was not stopped: pane %1 no longer holds .*; found \{"sessionId":"\$4"/.test(error.message))
})

test('an unconfirmed submission leaves the runtime running and is not typed again', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '66666666-6666-4666-8666-666666666666'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.onCapture = () => markMcpToolsListed(seat.launches[0].readyFile)
  // Enter is pressed, but no capture after it can be read.
  seat.captureFailsAfterEnter = true
  const launched = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') })
  assert.equal(launched.ok, true)
  assert.equal(launched.kickoff, 'submission-outcome-unknown')
  assert.match(launched.kickoffNote, /^Submission of the kickoff was attempted in fleet-enlisted, outcome unknown: the pane never showed it leave the composer.*left running and nothing was typed again/)
  assert.deepEqual(seat.stops, [], 'a possibly working agent is not stopped')
  assert.equal(typedKickoffs(seat), 1)

  seat.captureFailsAfterEnter = false
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') })
  assert.equal(woken.alreadyAlive, true)
  assert.equal(typedKickoffs(seat), 1, 'the next wake types nothing')
})

test('a send-keys failure while typing is an unknown outcome, never typed again', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '67676767-6767-4767-8767-676767676767'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.onCapture = () => markMcpToolsListed(seat.launches[0].readyFile)
  seat.sendFails = true
  let attempts = 0
  const deps = box.deps('a')
  const inject = deps.injectClaudePrompt
  deps.injectClaudePrompt = (...args) => { attempts += 1; return inject(...args) }
  const launched = await enlist(fx, { sessionId, socket: 'a', deps })
  assert.equal(launched.kickoff, 'submission-outcome-unknown')
  assert.match(launched.kickoffNote, /^Submission of the kickoff was attempted in fleet-enlisted, outcome unknown: tmux send-keys failed: server exited unexpectedly\./)
  assert.deepEqual(seat.stops, [], 'not stopped')
  assert.equal(seat.mark, null, 'not left marked as undelivered')
  assert.equal(attempts, 1)
})

test('a session that cannot be marked is never launched, and the next wake launches it', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '68686868-6868-4868-8868-686868686868'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.markFails = true
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') }),
    (error) => error.detail?.stage === 'kickoff-mark-failed' && error.detail.launched === false
      && /^Claude was not launched for enlisted \(fleet:68686868\): nothing was launched in fleet-enlisted: @tlda-kickoff=pending could not be set/.test(error.message))
  assert.equal(seat.launches.length, 0, 'no runtime')
  assert.equal(seat.live, false)
  assert.equal(typedKickoffs(seat), 0)

  // No runtime was left to misreport: the next wake launches normally.
  seat.markFails = false
  seat.onCapture = () => markMcpToolsListed(seat.launches[0].readyFile)
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a') })
  assert.equal(woken.kickoff, 'delivered')
  assert.equal(typedKickoffs(seat), 1)
})

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { spawn } from './index.mjs'
import { injectClaudePrompt } from './tmux.mjs'
import { markMcpToolsListed } from '../shared/mcp-ready.mjs'

// The kickoff of a resumed Claude waits for this launch's own MCP to list its
// tools (shared/mcp-ready.mjs), and a kickoff that could not be typed is owed
// to that runtime until a later wake types it (claude-kickoff.mjs). These run
// the real session-mode launcher and the real injector; tmux, the reservation
// and the pane probe are stubbed.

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
  return { root, projectsBase, pendingDir: path.join(root, 'pending') }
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
    if (!sockets.has(name)) sockets.set(name, { typed: [], launches: [], panePids: [], onCapture: null, composer: '', probe: null, onEnter: null, captureFailsAfterEnter: false, entered: false })
    return sockets.get(name)
  }
  return {
    socket,
    deps(name, { live = false, pendingDir }) {
      const state = socket(name)
      return {
        resolveApi: () => 'http://127.0.0.1:1',
        ensureServer: async () => {},
        sessionHasRuntime: async () => live,
        checkFreshNameAvailable: async () => {},
        resolveDnsAlias: async () => null,
        wsReserveShell: async () => {},
        kickoffPendingDir: pendingDir,
        sessionPaneAlive: async () => state.probe?.() ?? ({ probed: true, alive: state.panePids.length > 0, pids: state.panePids }),
        spawnTmux: async (tmuxSession, cwd, cmd) => {
          const script = /^source '([^']+)'$/.exec(cmd)?.[1]
          const text = script && existsSync(script) ? readFileSync(script, 'utf8') : cmd
          if (script) rmSync(script, { force: true })
          state.launches.push({ tmuxSession, readyFile: /FLEET_MCP_READY_FILE='([^']+)'/.exec(text)?.[1] || null })
          return true
        },
        injectClaudePrompt: (session, prompt, options) => injectClaudePrompt(session, prompt, {
          ...options,
          timeoutMs: 400,
          dialogGraceMs: 0,
          sleep: async () => {},
          // Claude's composer: typed text sits after the prompt until Enter
          // submits it.
          tmuxExec: async (_socket, command, ...args) => {
            if (command === 'capture-pane') {
              state.onCapture?.()
              if (state.captureFailsAfterEnter && state.entered) throw new Error('capture failed')
              return { stdout: `❯ ${state.composer}` }
            }
            const keys = args.at(-1)
            state.typed.push(keys)
            if (keys === 'C-u') state.composer = ''
            else if (keys === 'Enter') {
              if (state.composer) state.onEnter?.(state.composer)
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
  box.socket('a').panePids = [101]
  box.socket('a').onCapture = () => markMcpToolsListed(box.socket('a').launches[0].readyFile)
  const first = await enlist(fx, { sessionId: '11111111-1111-4111-8111-111111111111', socket: 'a', deps: box.deps('a', fx) })
  assert.equal(first.ok, true)
  // Socket b: its MCP never lists; socket a's MCP lists again meanwhile.
  box.socket('b').panePids = [202]
  box.socket('b').onCapture = () => markMcpToolsListed(box.socket('a').launches[0].readyFile)
  await assert.rejects(
    enlist(fx, { sessionId: '22222222-2222-4222-8222-222222222222', socket: 'b', deps: box.deps('b', fx) }),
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
  // Generation 1 times out and its runtime goes away.
  seat.panePids = [301]
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }), (error) => error.detail?.stage === 'mcp-tools-not-listed')
  seat.panePids = [302]
  // Generation 2: the old MCP's listing lands while the new launch waits.
  seat.onCapture = () => markMcpToolsListed(seat.launches[0].readyFile)
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }), (error) => error.detail?.stage === 'mcp-tools-not-listed')
  assert.equal(seat.typed.some((keys) => KICKOFF.test(keys)), false, 'the earlier generation\'s record did not release the kickoff')
})

test('a kickoff that timed out is typed by the next wake of the same runtime', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '44444444-4444-4444-8444-444444444444'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.panePids = [401]
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }),
    (error) => error.detail?.stage === 'mcp-tools-not-listed' && error.detail.pendingRecorded === true && /next wake/.test(error.message))
  assert.equal(seat.typed.some((keys) => KICKOFF.test(keys)), false)

  // A wake while the tools are still missing refuses again instead of
  // reporting the live process as an awake agent.
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) }),
    (error) => error.detail?.stage === 'mcp-tools-not-listed' && /on retry/.test(error.message))

  // The tools arrive; the next wake types the kickoff it owed.
  markMcpToolsListed(seat.launches[0].readyFile)
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(woken.alreadyAlive, true)
  assert.equal(woken.kickoff, 'delivered-owed')
  assert.equal(seat.typed.filter((keys) => KICKOFF.test(keys)).length, 1, 'typed exactly once')

  // Nothing is owed after that.
  const again = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(again.kickoff, undefined)
  assert.equal(seat.typed.filter((keys) => KICKOFF.test(keys)).length, 1)
})

test('a kickoff owed to one runtime is dropped when another runtime holds the seat', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '55555555-5555-4555-8555-555555555555'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.panePids = [501]
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }), (error) => error.detail?.pendingRecorded === true)
  seat.panePids = [502]
  markMcpToolsListed(seat.launches[0].readyFile)
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(woken.alreadyAlive, true)
  assert.equal(woken.kickoff, undefined)
  assert.equal(seat.typed.some((keys) => KICKOFF.test(keys)), false, 'nothing typed into a runtime the kickoff was not owed to')
})

const typedKickoffs = (seat) => seat.typed.filter((keys) => KICKOFF.test(keys)).length

async function owedKickoff(t, sessionId) {
  const fx = fixture(t)
  const box = machine(t)
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.panePids = [601]
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }), (error) => error.detail?.pendingRecorded === true)
  return { fx, box, seat }
}

test('concurrent wakes deliver an owed kickoff exactly once', async (t) => {
  const sessionId = '66666666-6666-4666-8666-666666666666'
  const { fx, box, seat } = await owedKickoff(t, sessionId)
  markMcpToolsListed(seat.launches[0].readyFile)
  const wakes = await Promise.allSettled([1, 2].map(() => enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })))
  assert.equal(typedKickoffs(seat), 1, `typed once, not once per wake: ${JSON.stringify(wakes.map((wake) => wake.status === 'fulfilled' ? wake.value.kickoff : wake.reason.detail?.stage))}`)
  const delivered = wakes.filter((wake) => wake.status === 'fulfilled' && wake.value.kickoff === 'delivered-owed')
  const refused = wakes.filter((wake) => wake.status === 'rejected')
  assert.equal(delivered.length, 1)
  assert.equal(refused.length, 1)
  assert.equal(refused[0].reason.detail.stage, 'kickoff-claimed', 'the other wake says another wake holds the kickoff')
})

function ambiguousSubmit(seat, transcript, { submits }) {
  // Enter takes, but no capture after it can be read: the injector cannot
  // confirm the submission either way.
  seat.captureFailsAfterEnter = true
  seat.onEnter = (text) => {
    if (submits) writeFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: text } })}\n`, { flag: 'a' })
  }
}

test('an unconfirmed submission that reached the transcript is not typed again', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '77777777-7777-4777-8777-777777777777'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.panePids = [701]
  seat.onCapture = () => { if (seat.launches[0]) markMcpToolsListed(seat.launches[0].readyFile) }
  ambiguousSubmit(seat, path.join(fx.projectsBase, '-work', `${sessionId}.jsonl`), { submits: true })
  const launched = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) })
  assert.equal(launched.ok, true, 'the transcript shows the kickoff was submitted')
  seat.captureFailsAfterEnter = false
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(woken.kickoff, undefined, 'nothing is owed')
  assert.equal(typedKickoffs(seat), 1)
})

test('an unconfirmed submission absent from the transcript is owed and typed once more', async (t) => {
  const fx = fixture(t)
  const box = machine(t)
  const sessionId = '88888888-8888-4888-8888-888888888888'
  writeSession(fx.projectsBase, sessionId, fx.root)
  const seat = box.socket('a')
  seat.panePids = [801]
  seat.onCapture = () => { if (seat.launches[0]) markMcpToolsListed(seat.launches[0].readyFile) }
  ambiguousSubmit(seat, path.join(fx.projectsBase, '-work', `${sessionId}.jsonl`), { submits: false })
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', fx) }),
    (error) => error.detail?.stage === 'submit-not-found' && error.detail.pendingRecorded === true)
  seat.captureFailsAfterEnter = false
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(woken.kickoff, 'delivered-owed')
  assert.equal(typedKickoffs(seat), 2, 'typed again because the first was never submitted')
})

test('a wake that cannot probe the owed runtime refuses instead of reporting it awake', async (t) => {
  const sessionId = '99999999-9999-4999-8999-999999999999'
  const { fx, box, seat } = await owedKickoff(t, sessionId)
  markMcpToolsListed(seat.launches[0].readyFile)
  seat.probe = () => ({ probed: false, alive: false, pids: [] })
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) }),
    (error) => error.detail?.stage === 'kickoff-owed-unknown' && /pane probe could not say/.test(error.message))
  assert.equal(typedKickoffs(seat), 0)
  seat.probe = null
  const woken = await enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) })
  assert.equal(woken.kickoff, 'delivered-owed', 'still owed after the unknown read')
})

test('an unreadable owed-kickoff record refuses instead of reporting the runtime awake', async (t) => {
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const { fx, box, seat } = await owedKickoff(t, sessionId)
  const [record] = readdirSync(fx.pendingDir)
  writeFileSync(path.join(fx.pendingDir, record), '{"tmuxSession": ')
  await assert.rejects(enlist(fx, { sessionId, socket: 'a', deps: box.deps('a', { ...fx, live: true }) }),
    (error) => error.detail?.stage === 'kickoff-owed-unknown' && /is not JSON/.test(error.message))
  assert.equal(typedKickoffs(seat), 0)
})

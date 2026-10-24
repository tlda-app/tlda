import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { captureSessionRuntime, readKickoffMark, setKickoffMark, stopSessionRuntime } from './tmux.mjs'

// A launch that could not deliver its kickoff stops the runtime it started,
// and only that one: identified by tmux session and pane id and by the pane
// process's start time, all read at launch.

const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()
const skip = hasTmux ? false : 'tmux not installed'
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

function server(t) {
  const socket = `stop-runtime-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
  t.after(() => { try { tmux('kill-server') } catch { /* already gone */ } })
  return { socket, tmux }
}

async function untilRunning(pattern) {
  const deadline = Date.now() + 5000
  while (!pattern.test(execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' })) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
}

test('stopping the launched runtime leaves none of its processes running', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  // A child that ignores the hangup tmux sends, as a harness's MCP child can.
  tmux('new-session', '-d', '-s', 'agent', `sh -c "(trap '' HUP; exec sleep 300) & exec sleep 301"`)
  await untilRunning(/sleep 300/)
  const owned = await captureSessionRuntime('agent', { tmuxSocket: socket })
  const result = await stopSessionRuntime(owned, { tmuxSocket: socket, waitMs: 1000 })
  assert.equal(result.stopped, true, JSON.stringify(result))
  assert.equal(result.pids.length, 2, `the pane process and its child: ${JSON.stringify(result)}`)
  assert.deepEqual(result.pids.filter(alive), [])
  assert.throws(() => tmux('has-session', '-t', '=agent'), 'the session is gone')
})

test('a seat replaced under the same name is not stopped', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  tmux('new-session', '-d', '-s', 'agent', 'sleep 302')
  await untilRunning(/sleep 302/)
  const owned = await captureSessionRuntime('agent', { tmuxSocket: socket })
  // Someone else's runtime takes the name.
  tmux('kill-session', '-t', '=agent')
  tmux('new-session', '-d', '-s', 'agent', 'sleep 303')
  await untilRunning(/sleep 303/)
  const replacement = await captureSessionRuntime('agent', { tmuxSocket: socket })
  const result = await stopSessionRuntime(owned, { tmuxSocket: socket, waitMs: 500 })
  assert.equal(result.stopped, false)
  assert.equal(result.refused, true, JSON.stringify(result))
  assert.match(result.error, new RegExp(`pane \\${owned.paneId} could not be read|no longer holds`))
  assert.equal(alive(replacement.panePid), true, 'the replacement keeps running')
  tmux('has-session', '-t', '=agent')
})

test('a pid reused by another process is neither stopped nor signalled', async () => {
  const owned = { session: 'agent', sessionId: '$7', paneId: '%9', panePid: 4242, panePidStart: 'Sat Oct 24 23:00:00 2026' }
  const calls = []
  const tmuxExec = async (_socket, command, ...args) => {
    calls.push([command, ...args])
    return { stdout: '$7 %9 4242\n' }
  }
  const signals = []
  // The pane's pid now belongs to a process started later.
  const refused = await stopSessionRuntime(owned, {
    tmuxExec,
    listProcesses: async () => '4242 1 Sat Oct 24 23:30:00 2026\n',
    signal: (pid, sig) => signals.push([pid, sig]),
  })
  assert.equal(refused.refused, true)
  assert.match(refused.error, /no longer holds the runtime this launch started/)
  assert.deepEqual(calls.map(([command]) => command), ['display-message'], 'no kill-session')
  // A survivor whose pid was reused after the kill is not signalled.
  let reads = 0
  const result = await stopSessionRuntime(owned, {
    tmuxExec,
    listProcesses: async () => (reads++ === 0
      ? '4242 1 Sat Oct 24 23:00:00 2026\n4243 4242 Sat Oct 24 23:00:01 2026\n'
      : '4243 1 Sat Oct 24 23:31:00 2026\n'),
    signal: (pid, sig) => signals.push([pid, sig]),
    waitMs: 0,
  })
  assert.equal(result.stopped, true, JSON.stringify(result))
  assert.deepEqual(signals, [])
})

test('a runtime never identified is not stopped', async () => {
  const result = await stopSessionRuntime({ error: "can't find pane: =agent:" })
  assert.equal(result.refused, true)
  assert.match(result.error, /never identified \(can't find pane: =agent:\)/)
})

test('the kickoff mark lives on the launched session and goes with it', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  tmux('new-session', '-d', '-s', 'agent', 'sleep 304')
  const owned = await captureSessionRuntime('agent', { tmuxSocket: socket })
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), null)
  await setKickoffMark(owned, 'pending', { tmuxSocket: socket })
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), 'pending')
  await setKickoffMark(owned, null, { tmuxSocket: socket })
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), null)
  await setKickoffMark(owned, 'pending', { tmuxSocket: socket })
  tmux('kill-session', '-t', '=agent')
  tmux('new-session', '-d', '-s', 'agent', 'sleep 305')
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), null, 'a new session of the name starts unmarked')
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import test from 'node:test'

import { tmpdir } from 'node:os'
import path from 'node:path'

import { exactTmuxTargets } from '../shared/tmux-target.mjs'
import { captureSessionRuntime, readKickoffMark, setKickoffMark, spawnTmux, stopSessionRuntime } from './tmux.mjs'

// A launch that could not deliver its kickoff stops the runtime it started,
// and only that one: the pane its spawn ran in, that pane's session id and the
// pane process's start time, all read at launch.

const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()
// spawnTmux launches through /bin/zsh -lc, as fleet launches do.
const skip = !hasTmux ? 'tmux not installed' : (!existsSync('/bin/zsh') ? '/bin/zsh not installed' : false)
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

function server(t) {
  const socket = `stop-runtime-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
  t.after(() => { try { tmux('kill-server') } catch { /* already gone */ } })
  return { socket, tmux }
}

async function launch(socket, cmd) {
  const report = {}
  assert.equal(await spawnTmux('agent', tmpdir(), cmd, { autoDismiss: false, tmuxSocket: socket, report }), true)
  assert.match(report.paneId || '', /^%\d+$/, 'the spawn names its pane')
  return report.paneId
}

async function untilRunning(pattern) {
  const deadline = Date.now() + 5000
  while (!pattern.test(execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' })) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
}

test('stopping the launched runtime leaves none of its processes running', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  // A child that ignores the hangup tmux sends, as a harness's MCP child can.
  const paneId = await launch(socket, `sh -c "(trap '' HUP; exec sleep 300) & exec sleep 301"`)
  await untilRunning(/sleep 300/)
  const owned = await captureSessionRuntime('agent', paneId, { tmuxSocket: socket })
  const result = await stopSessionRuntime(owned, { tmuxSocket: socket, waitMs: 1000 })
  assert.equal(result.stopped, true, JSON.stringify(result))
  assert.equal(result.pids.length, 2, `the pane process and its child: ${JSON.stringify(result)}`)
  assert.deepEqual(result.pids.filter(alive), [])
  assert.throws(() => tmux('has-session', '-t', '=agent'), 'the session is gone')
})

test('a seat replaced under the same name is not stopped', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  const paneId = await launch(socket, 'sleep 302')
  await untilRunning(/sleep 302/)
  const owned = await captureSessionRuntime('agent', paneId, { tmuxSocket: socket })
  // Someone else's runtime takes the name.
  tmux('kill-session', '-t', '=agent')
  const replacementPane = await launch(socket, 'sleep 303')
  await untilRunning(/sleep 303/)
  const replacement = await captureSessionRuntime('agent', replacementPane, { tmuxSocket: socket })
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
  const owned = await captureSessionRuntime('agent', await launch(socket, 'sleep 304'), { tmuxSocket: socket })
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

test('ownership is the pane the spawn ran in, not whichever pane is current', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  const paneId = await launch(socket, 'sleep 308')
  // Another pane opens in the session and becomes the current one.
  const other = tmux('split-window', '-P', '-F', '#{pane_id}', '-t', paneId, 'sleep 309').trim()
  assert.equal(tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim(), other)
  const owned = await captureSessionRuntime('agent', paneId, { tmuxSocket: socket })
  assert.equal(owned.paneId, paneId)
})

test('a stop leaves the session\'s other panes running', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  const paneId = await launch(socket, 'sleep 306')
  const other = tmux('split-window', '-P', '-F', '#{pane_id}', '-t', paneId, 'sleep 307').trim()
  await untilRunning(/sleep 307/)
  const owned = await captureSessionRuntime('agent', paneId, { tmuxSocket: socket })
  const result = await stopSessionRuntime(owned, { tmuxSocket: socket, waitMs: 1000 })
  assert.equal(result.stopped, true, JSON.stringify(result))
  const panes = tmux('list-panes', '-t', '=agent', '-F', '#{pane_id} #{pane_pid}').trim().split('\n')
  assert.deepEqual(panes.map((line) => line.split(' ')[0]), [other], 'only the launched pane is gone')
  assert.equal(alive(Number(panes[0].split(' ')[1])), true)
})

test('respawning a seat reports the pane it respawned', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  // A seat whose runtime has exited: its pane stays, dead.
  tmux('new-session', '-d', '-s', 'agent', 'sleep 0.3')
  tmux('set-option', '-w', '-t', '=agent:', 'remain-on-exit', 'on')
  const seat = tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim()
  const deadline = Date.now() + 5000
  while (tmux('display-message', '-p', '-t', seat, '#{pane_dead}').trim() !== '1' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(await launch(socket, 'sleep 310'), seat)
})

// The launched command reads the session's mark as it starts: it must already
// be there, so no runtime ever runs unmarked.
async function launchMarked(t, socket, { tmuxExec } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mark-first-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = path.join(dir, 'seen')
  const report = {}
  // Written whole, then renamed into place: the file appears only with its
  // content, so a reader never sees the redirection's empty file.
  const launch = () => spawnTmux('agent', dir, `tmux show-options -qv @tlda-kickoff > '${seen}.tmp' && mv '${seen}.tmp' '${seen}'; exec sleep 312`, { autoDismiss: false, tmuxSocket: socket, report, markPending: true, ...(tmuxExec ? { tmuxExec } : {}) })
  return { seen, report, launch }
}

async function untilFile(file) {
  const deadline = Date.now() + 5000
  while (!existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null
}

test('a new session is marked before its command starts', { skip }, async (t) => {
  const { socket } = server(t)
  const { seen, report, launch } = await launchMarked(t, socket)
  assert.equal(await launch(), true)
  assert.equal(await untilFile(seen), 'pending', 'the command saw the mark when it started')
  assert.match(report.paneId, /^%\d+$/)
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), 'pending')
})

test('a dead seat is marked before its command is respawned', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  tmux('new-session', '-d', '-s', 'agent', 'sleep 0.3')
  tmux('set-option', '-w', '-t', '=agent:', 'remain-on-exit', 'on')
  const seat = tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim()
  const deadline = Date.now() + 5000
  while (tmux('display-message', '-p', '-t', seat, '#{pane_dead}').trim() !== '1' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  const { seen, report, launch } = await launchMarked(t, socket)
  assert.equal(await launch(), true)
  assert.equal(report.paneId, seat)
  assert.equal(await untilFile(seen), 'pending')
})

test('a launch whose mark does not take starts nothing', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  const real = async (_socket, ...args) => ({ stdout: execFileSync('tmux', ['-L', socket, ...exactTmuxTargets(args)], { encoding: 'utf8', env: { ...process.env, TMUX: '' } }) })
  const tmuxExec = async (sock, ...args) => {
    if (args[0] === 'set-option' && args.includes('@tlda-kickoff')) throw new Error('server exited unexpectedly')
    return real(sock, ...args)
  }
  // Keep the server up independently of the session under test.
  tmux('new-session', '-d', '-s', 'keepalive', 'sleep 313')
  const { seen, launch } = await launchMarked(t, socket, { tmuxExec })
  await assert.rejects(launch(), (error) => error.kickoffMarkFailed === true
    && /nothing was launched in agent: @tlda-kickoff=pending could not be set on \$\d+ \(server exited unexpectedly\)/.test(error.message))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(existsSync(seen) || existsSync(`${seen}.tmp`), false, 'the command never ran')
  assert.throws(() => tmux('has-session', '-t', '=agent'), 'the created session is gone')
})

test('a launch that loses a dead seat leaves the winner\'s mark', { skip }, async (t) => {
  const { socket, tmux } = server(t)
  tmux('new-session', '-d', '-s', 'agent', 'sleep 0.3')
  tmux('set-option', '-w', '-t', '=agent:', 'remain-on-exit', 'on')
  const seat = tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim()
  const deadline = Date.now() + 5000
  while (tmux('display-message', '-p', '-t', seat, '#{pane_dead}').trim() !== '1' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  const real = async (_socket, ...args) => ({ stdout: execFileSync('tmux', ['-L', socket, ...exactTmuxTargets(args)], { encoding: 'utf8', env: { ...process.env, TMUX: '' } }) })
  // Both launches see the seat dead; the loser's respawn comes after the
  // winner's and fails because the pane is live.
  let releaseLoser
  const loserMayRespawn = new Promise((resolve) => { releaseLoser = resolve })
  const loserExec = async (sock, ...args) => {
    if (args[0] === 'respawn-pane') await loserMayRespawn
    return real(sock, ...args)
  }
  const loser = spawnTmux('agent', tmpdir(), 'sleep 314', { autoDismiss: false, tmuxSocket: socket, markPending: true, tmuxExec: loserExec })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(await spawnTmux('agent', tmpdir(), 'sleep 315', { autoDismiss: false, tmuxSocket: socket, markPending: true }), true, 'the winner launches')
  releaseLoser()
  assert.equal(await loser, false, 'the loser launches nothing')
  assert.equal(await readKickoffMark('agent', { tmuxSocket: socket }), 'pending', 'the winner\'s mark survives')
})

// A harness that exits can leave its pane at a bare shell prompt. Launches
// never replace a live pane, and automatic hibernation held a session with no
// harness runtime, so such a session sat forever: every wake failed on it and
// every hibernation held (classroom-deputy-sol, 2026-12-05, 125 failed wakes).
import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { execFileSync, spawn } from 'node:child_process'

import { livePaneDescription, sessionRuntimeState, shellOnlyPanes } from './tmux.mjs'

test('only a bare shell with no child process is shell-only', () => {
  const ps = pid => args => `${pid} 1 ${args}`
  assert.equal(shellOnlyPanes(['10'], ps(10)('-zsh')), true)
  assert.equal(shellOnlyPanes(['10'], ps(10)('/bin/zsh -l')), true)
  assert.equal(shellOnlyPanes(['10'], `${ps(10)('-zsh')}\n11 10 sleep 60`), false, 'a shell running a command')
  assert.equal(shellOnlyPanes(['10'], ps(10)("zsh -lc source '/tmp/launch.sh'")), false, 'a launch shell')
  assert.equal(shellOnlyPanes(['10'], ps(10)('node /opt/codex.js')), false)
  assert.equal(shellOnlyPanes([], ''), false)
})

const socket = `tlda-shell-only-${process.pid}`
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
const skip = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return false } catch { return 'tmux not available' } })()
after(() => { try { tmux('kill-server') } catch { /* already gone */ } })
const settle = () => new Promise(resolve => setTimeout(resolve, 700))

test('a real session at a bare shell prompt reads shell-only, and says so when a launch declines it', { skip }, async () => {
  tmux('new-session', '-d', '-s', 'bare', '-x', '80', '-y', '20')
  await settle()
  const state = await sessionRuntimeState('bare', { tmuxSocket: socket })
  assert.equal(state.probed, true)
  assert.equal(state.runtime, false)
  assert.equal(state.shellOnly, true)
  assert.match(await livePaneDescription('bare', { tmuxSocket: socket }), /bare shell prompt \(its harness has exited\)/)
})

test('a shell running a command is not shell-only', { skip }, async () => {
  tmux('new-session', '-d', '-s', 'busy', '-x', '80', '-y', '20')
  await settle()
  tmux('send-keys', '-t', 'busy', 'sleep 30', 'Enter')
  await settle()
  const state = await sessionRuntimeState('busy', { tmuxSocket: socket })
  assert.equal(state.shellOnly, false)
  assert.match(await livePaneDescription('busy', { tmuxSocket: socket }), /not a harness/)
})

test('a bare shell with a client attached is not shell-only', { skip }, async () => {
  tmux('new-session', '-d', '-s', 'viewed', '-x', '80', '-y', '20')
  const env = { ...process.env }
  delete env.TMUX
  // The client's input is a pipe that stays open: end-of-file would reach the
  // shell and end it, and \`script\` needs a real pipe rather than a socket.
  const client = spawn('sh', ['-c', `sleep 120 | script -q /dev/null tmux -L ${socket} attach -t viewed`], { env, stdio: 'ignore', detached: true })
  try {
    for (let i = 0; i < 50 && !tmux('list-clients', '-t', 'viewed').trim(); i++) await new Promise(r => setTimeout(r, 100))
    await settle()
    const state = await sessionRuntimeState('viewed', { tmuxSocket: socket })
    assert.equal(state.bareShell, true)
    assert.equal(state.shellOnly, false, 'a person may be at that prompt')
  } finally {
    try { process.kill(-client.pid, 'SIGTERM') } catch { /* client already gone */ }
  }
})

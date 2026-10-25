// spawnTmux types a shell launch into the pane it created or respawned, by id:
// a pane made current in between must not receive it. Real tmux.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { spawnTmux } from './tmux.mjs'
import { exactTmuxTargets } from '../shared/tmux-target.mjs'

const has = (command, args) => { try { execFileSync(command, args, { stdio: 'ignore' }); return true } catch { return false } }
const skip = !has('tmux', ['-V']) ? 'tmux not installed' : (!existsSync('/bin/zsh') ? 'no /bin/zsh, through which spawnTmux launches' : false)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function rig(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `spawn-tmux-pane-${name}-`))
  const socket = `spawn-tmux-pane-${name}-${process.pid}`
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
  const tmuxExec = async (_socket, ...args) => ({ stdout: (await promisify(execFile)('tmux', ['-L', socket, ...exactTmuxTargets(args)], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })).stdout })
  t.after(() => {
    try { tmux('kill-server') } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, socket, tmux, tmuxExec }
}

async function waitForFile(path) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(100)) if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  return null
}

test('a shell launch goes to the created pane after another pane became current', { skip, timeout: 30_000 }, async (t) => {
  const { dir, socket, tmux, tmuxExec } = rig(t, 'new')
  const out = join(dir, 'ran-in')
  // Another pane becomes current right after the session is created.
  const exec = async (sock, ...args) => {
    const result = await tmuxExec(sock, ...args)
    if (args[0] === 'new-session') tmux('split-window', '-t', '=agent:')
    return result
  }
  const report = {}
  const launched = await spawnTmux('agent', dir, `echo $TMUX_PANE > ${out}`, { sendKeys: true, autoDismiss: false, tmuxSocket: socket, tmuxExec: exec, report })
  assert.equal(launched, true)
  assert.match(report.paneId, /^%\d+$/)
  assert.notEqual(tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim(), report.paneId, 'another pane is current')
  assert.equal(await waitForFile(out), report.paneId, 'the launch ran in the pane spawnTmux created')
})

test('a dead seat is respawned by its pane id and reports it', { skip, timeout: 30_000 }, async (t) => {
  const { dir, socket, tmux, tmuxExec } = rig(t, 'dead')
  tmux('new-session', '-d', '-s', 'agent', 'sleep 600')
  tmux('set-option', '-w', '-t', '=agent:', 'remain-on-exit', 'on')
  tmux('respawn-pane', '-k', '-t', '=agent:', 'true')
  for (const deadline = Date.now() + 5000; tmux('display-message', '-p', '-t', '=agent:', '#{pane_dead}').trim() !== '1' && Date.now() < deadline;) await sleep(50)
  const seat = tmux('display-message', '-p', '-t', '=agent:', '#{pane_id}').trim()
  const out = join(dir, 'ran-in')
  const report = {}
  assert.equal(await spawnTmux('agent', dir, `echo $TMUX_PANE > ${out}`, { autoDismiss: false, tmuxSocket: socket, tmuxExec, report }), true)
  assert.equal(report.paneId, seat)
  assert.equal(await waitForFile(out), seat)
})

test('a live pane is never replaced', { skip, timeout: 30_000 }, async (t) => {
  const { dir, socket, tmux, tmuxExec } = rig(t, 'live')
  tmux('new-session', '-d', '-s', 'agent', 'sleep 600')
  const out = join(dir, 'ran-in')
  assert.equal(await spawnTmux('agent', dir, `echo $TMUX_PANE > ${out}`, { autoDismiss: false, tmuxSocket: socket, tmuxExec, report: {} }), false)
  await sleep(1000)
  assert.equal(existsSync(out), false)
})

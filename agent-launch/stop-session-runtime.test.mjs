import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { stopSessionRuntime } from './tmux.mjs'

// A launch that could not deliver its kickoff stops the runtime it started and
// says whether its processes are gone. Real tmux: the pane runs a process and a
// child of it that ignores the hangup tmux sends, as a harness's MCP child can.

const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

test('stopping a session leaves none of its processes running', { skip: hasTmux ? false : 'tmux not installed' }, async (t) => {
  const socket = `stop-runtime-${process.pid}`
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', env: { ...process.env, TMUX: '' } })
  t.after(() => { try { tmux('kill-server') } catch { /* already gone */ } })
  tmux('new-session', '-d', '-s', 'agent', `sh -c "(trap '' HUP; exec sleep 300) & exec sleep 301"`)
  const deadline = Date.now() + 5000
  while (!/sleep 300/.test(execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' })) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))

  const result = await stopSessionRuntime('agent', { tmuxSocket: socket, waitMs: 1000 })
  assert.equal(result.stopped, true, JSON.stringify(result))
  assert.equal(result.pids.length, 2, `the pane process and its child: ${JSON.stringify(result)}`)
  assert.deepEqual(result.pids.filter(alive), [])
  assert.throws(() => tmux('has-session', '-t', '=agent'), 'the session is gone')
})

test('a session whose processes cannot be read is not reported stopped', async () => {
  const result = await stopSessionRuntime('agent', { tmuxExec: async () => { throw new Error("can't find session: agent") } })
  assert.equal(result.stopped, false)
  assert.match(result.error, /could not read the session's processes before stopping it: can't find session: agent/)
})

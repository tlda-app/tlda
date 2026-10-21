import test from 'node:test'
import assert from 'node:assert/strict'

import { parseLaunchdJobState, parseLaunchdPid } from '../cli/lib/daemon-supervision-transition.mjs'

test('parseLaunchdPid reads the top-level pid', () => {
  assert.equal(parseLaunchdPid('\tstate = running\n\tpid = 54106\n'), 54106)
  assert.equal(parseLaunchdPid('\tstate = exited\n'), null)
  assert.equal(parseLaunchdPid(''), null)
})

test('a running service reports loaded with its pid', () => {
  const printed = 'gui/501/com.tlda.fleet-daemon.testing = {\n\tstate = running\n\tpid = 54106\n\t\tstate = active\n}\n'
  assert.deepEqual(parseLaunchdJobState(printed), { loaded: true, pid: 54106, state: 'running', running: true })
})

test('a loaded service with no pid is not running', () => {
  const printed = 'gui/501/com.tlda.fleet-daemon.testing = {\n\tstate = exited\n\tlast exit code = 1\n}\n'
  const state = parseLaunchdJobState(printed)
  assert.equal(state.loaded, true)
  assert.equal(state.pid, null)
  assert.equal(state.state, 'exited')
  assert.equal(state.running, false)
})

test('a pid without an observed running state is not running', () => {
  const printed = 'gui/501/com.tlda.fleet-daemon.testing = {\n\tstate = spawned\n\tpid = 54106\n}\n'
  const state = parseLaunchdJobState(printed)
  assert.equal(state.pid, 54106)
  assert.equal(state.running, false)
})

test('no print output means not loaded', () => {
  assert.deepEqual(parseLaunchdJobState(null), { loaded: false, pid: null, state: null, running: false })
  assert.deepEqual(parseLaunchdJobState(''), { loaded: false, pid: null, state: null, running: false })
})

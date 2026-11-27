import test from 'node:test'
import assert from 'node:assert/strict'
import {appliedJobState, daemonApplyReadiness, restoredDaemonRuntimeText} from '../cli/lib/config-apply-verification.mjs'
import {parse} from 'yaml'

const pid = 1234
const root = '/deploy/releases/accepted'
const script = '/deploy/current/bin/fleet-daemon.mjs'
const logText = `[daemon] fleet-daemon 0.1.1 starting pid=${pid}\n[gate1-trace] welcome-received {}\n[daemon] connected work received: 145 projects\n`
const healthy = {printed: `state = running\npid = ${pid}\n`, definitionMatches: true, alive: true, daemon: true,
  command: `/usr/bin/node --import tsx ${script}`, cwd: root, root, script, logText}

test('daemon apply verifies definition, real cwd, process command and its own welcome', () => {
  assert.deepEqual(appliedJobState(healthy), {ready: true, projects: 145, pid})
  for (const delta of [{definitionMatches: false}, {alive: false}, {cwd: '/source'}, {command: '/usr/bin/node /source/bin/fleet-daemon.mjs'}, {logText: ''}]) {
    assert.equal(appliedJobState({...healthy, ...delta}).ready, false, JSON.stringify(delta))
  }
})

test('another daemon startup cannot supply the welcome or project receipt', () => {
  assert.equal(daemonApplyReadiness(logText, 2345).ready, false)
  assert.equal(daemonApplyReadiness(`[daemon] fleet-daemon starting pid=2345\n${logText}`, 2345).ready, false)
  assert.equal(daemonApplyReadiness(`[daemon] fleet-daemon starting pid=${pid}\n[gate1-trace] welcome-received {}\n`, pid).ready, false)
  assert.equal(daemonApplyReadiness(logText.replace('pid=1234', 'pid=12345'), pid).ready, false)
  assert.equal(daemonApplyReadiness(logText + '[daemon] fleet-daemon starting pid=9999\n', pid).ready, false)
})

test('rollback restores only the previous runtime declaration and refuses a concurrent change', () => {
  const text = 'machineId: unchanged\nenvironments:\n  default: testing\n  values:\n    testing:\n      runtimeRoot: /deploy/current\n      store: https://example.invalid\n'
  const restored = parse(restoredDaemonRuntimeText(text, {envName: 'testing', proposedRoot: '/deploy/current', oldRoot: '/source'}))
  const expected = parse(text)
  expected.environments.values.testing.runtimeRoot = '/source'
  assert.deepEqual(restored, expected)
  assert.throws(() => restoredDaemonRuntimeText(text, {envName: 'testing', proposedRoot: '/different', oldRoot: '/source'}), /changed concurrently/)
})

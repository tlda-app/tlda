import test from 'node:test'
import assert from 'node:assert/strict'
import { readProcessSnapshot } from './tmux.mjs'

const noSleep = async () => {}

test('a ps that fails once under load is retried, not reported as a failed census', async () => {
  let calls = 0
  const exec = async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error('Command failed: ps -eo pid,ppid,args\n'), { killed: true, signal: 'SIGTERM', stderr: '' })
    return { stdout: '  PID  PPID ARGS\n10 1 codex\n' }
  }
  assert.equal(await readProcessSnapshot({ exec, sleep: noSleep }), '  PID  PPID ARGS\n10 1 codex\n')
  assert.equal(calls, 2)
})

test('a ps that keeps failing says what every attempt did', async () => {
  let calls = 0
  const errors = [
    Object.assign(new Error('Command failed: ps -eo pid,ppid,args\n'), { killed: true, signal: 'SIGTERM', stderr: '' }),
    Object.assign(new Error('Command failed: ps -eo pid,ppid,args\nps: sysctl'), { code: 1, stderr: 'ps: sysctl' }),
    Object.assign(new Error('spawn ps EAGAIN'), { code: 'EAGAIN' }),
  ]
  const exec = async () => { throw errors[calls++] }
  await assert.rejects(readProcessSnapshot({ exec, sleep: noSleep, now: () => 0 }), error => {
    assert.equal(calls, 3)
    assert.match(error.message, /^ps -eo pid,ppid,args failed 3 times/)
    assert.match(error.message, /attempt 1: killed by SIGTERM after 0ms \(timeout 15000ms\)/)
    assert.match(error.message, /attempt 2: exit 1 after 0ms: ps: sysctl/)
    assert.match(error.message, /attempt 3: exit EAGAIN/)
    return true
  })
})

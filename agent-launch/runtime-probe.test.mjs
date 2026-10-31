import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeStateFromProcessList, runtimeSessionsFromProcessList } from './tmux.mjs'

const panes = 'probe\t0\t100\t%1'

test('a shell mentioning a future harness command is not a running harness', () => {
  for (const command of [
    '/bin/sh -c sleep 120; node /missing/bot.mjs',
    '/bin/zsh -lc /opt/bin/codex resume session-1',
    '/bin/zsh -lc /opt/bin/muse-bin-1.1.1 --workspace /workspace',
  ]) {
    const ps = `100 1 ${command}\n101 100 sleep 120`
    assert.equal(runtimeStateFromProcessList(['100'], ps).runtime, false, command)
    assert.deepEqual(runtimeSessionsFromProcessList(panes, ps).names, [], command)
  }
})

test('both probes recognize actual harness executables and Node launchers', () => {
  for (const command of [
    '/opt/bin/claude --model example',
    '/opt/bin/codex resume session-1',
    '/opt/bin/muse-bin-1.1.1 --workspace /workspace',
    '/opt/bin/node /workspace/bot.mjs',
    'node /opt/bin/codex --no-alt-screen',
  ]) {
    const ps = `100 1 /bin/zsh\n101 100 ${command}`
    assert.equal(runtimeStateFromProcessList(['100'], ps).runtime, true, command)
    assert.deepEqual(runtimeSessionsFromProcessList(panes, ps).names, ['probe'], command)
  }
})

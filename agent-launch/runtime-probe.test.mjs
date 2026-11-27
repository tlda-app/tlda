import assert from 'node:assert/strict'
import test from 'node:test'
import { runtimeStateFromProcessList, runtimeSessionsFromProcessList, listRuntimeSessionNames, tmuxServerAbsent } from './tmux.mjs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const panes = 'probe\t0\t100\t%1'

test('only an observed absent tmux server permits an empty census', () => {
  const missing = {code:1,stderr:'error connecting to /private/tmp/tmux-501/default (No such file or directory)\n'}
  assert.equal(tmuxServerAbsent(missing),true)
  assert.equal(tmuxServerAbsent({code:1,stderr:'no server running on /tmp/tmux-501/default\n'}),true)
  assert.equal(tmuxServerAbsent({code:1,stderr:'no sessions\n'}),true)
  for (const other of [
    {...missing,code:'ENOENT'}, {...missing,killed:true}, {...missing,signal:'SIGTERM'},
    {code:1,stderr:'error connecting to /private/tmp/tmux-501/default (Permission denied)'},
    {code:'ENOENT',message:'spawn tmux ENOENT'}, {code:1,stderr:'unknown probe failure'},
    {code:1,signal:'SIGTERM',stderr:'no server running on /tmp/default'},
    {code:1,stderr:'error connecting to /tmp/no sessions (Permission denied)'},
    {code:1,message:'no server running'},
  ]) assert.equal(tmuxServerAbsent(other),false,JSON.stringify(other))
})

test('a never-started real tmux socket is an observed empty runtime census', async t => {
  if (spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux is not installed')
  const state = await listRuntimeSessionNames({ tmuxSocket: 'tlda-probe-' + randomUUID() })
  assert.equal(state.probed, true, JSON.stringify(state))
  assert.deepEqual(state.names, [])
  assert.equal(state.panesProbed, true)
})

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

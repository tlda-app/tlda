import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import test from 'node:test'
import { captureTmuxPanes } from './tmux-pane-batch.mjs'

const run = promisify(execFile)

test('one real tmux process captures exact targets and continues past a missing pane', async t => {
  const tmuxArgs = ['-L', `tlda-capture-test-${randomUUID()}`]
  try { await run('tmux', ['-V']) } catch { t.skip('tmux is unavailable'); return }
  t.after(async () => { await run('tmux', [...tmuxArgs, 'kill-server']).catch(() => {}) })
  for (const session of ['one-long', "quote' name", 'last']) {
    await run('tmux', [...tmuxArgs, 'new-session', '-d', '-s', session, 'sleep 60'])
  }
  let processes = 0
  const capture = sessions => captureTmuxPanes(sessions, { tmuxArgs, escapes: true,
    run: (...args) => { processes++; return run(...args) } })
  const panes = await capture(['one', 'one-long', "quote' name", 'gone', 'last', 'last'])
  assert.equal(processes, 1)
  assert.equal(panes.has('one'), false, 'a prefix must not capture another session')
  assert.equal(panes.has('gone'), false, 'failure must not become an empty successful reading')
  assert.deepEqual([...panes.keys()], ['one-long', "quote' name", 'last'])
  assert.ok(panes.get('last').includes('\n'), 'a successful blank terminal is still a reading')
})

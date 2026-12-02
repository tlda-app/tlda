import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MintStore } from './mint-store.mjs'
import { createDaemonWakeCore } from './wake-core.mjs'

test('a wake that resumes from a moved transcript updates daemon_mints.session_path', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-session-path-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new MintStore(path.join(dir, 'daemon-mints.sqlite'), { defaultEnvName: 'testing' })
  t.after(() => store.close())

  const oldPath = '/example/.claude/projects/work/sess-1.jsonl'
  const movedPath = '/example/.tlda/configs-team/lane-1/projects/work/sess-1.jsonl'

  store.ensure('mint-moved')
  store.setFact('mint-moved', 'friendly_name', 'seatmove-test')
  store.setFact('mint-moved', 'launch_recipe', { cwd: '/example/work', harness: 'claude' })
  store.setFact('mint-moved', 'fleet_id', 'fleet:moved1')
  store.updateProcessState('mint-moved', { cwd: '/example/work', harness: 'claude', tmux_session: 'fleet-moved-old', daemon_key: 'mini:testing' })
  store.updateSessionFacts('mint-moved', { sessionId: 'sess-1', sessionPath: oldPath })
  store.markJoined('mint-moved')

  let live = false
  const wake = createDaemonWakeCore({
    store,
    targetDaemonKey: 'mini:testing',
    processAlive: async () => live,
    resumeSession: async () => {
      live = true
      return {
        tmux_session: 'fleet-moved-new',
        harness: 'claude',
        cwd: '/example/work',
        session_id: 'sess-1',
        session_path: movedPath,
      }
    },
  })

  const result = await wake('fleet:moved1')
  assert.equal(result.ok, true)
  assert.equal(result.resumed, true)
  assert.equal(result.sessionPath, movedPath, 'wake result carries the updated mint sessionPath')
  assert.equal(store.get('mint-moved').sessionPath, movedPath, 'daemon_mints.session_path updated to the moved path')
})

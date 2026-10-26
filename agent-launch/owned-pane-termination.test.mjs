import assert from 'node:assert/strict'
import test from 'node:test'
import { terminateOwnedTmuxPane } from './tmux.mjs'

test('termination kills only the created pane and verifies absence while preserving sibling panes', async () => {
  let rows = '%11\tfleet-owned\n%12\tfleet-owned\n%20\tfleet-other\n'
  const killed = []
  const result = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxSocket: 'unused',
    tmuxExec: async (_socket, operation, ...args) => {
      if (operation === 'list-panes') return { stdout: rows }
      assert.equal(operation, 'kill-pane')
      killed.push(args)
      rows = rows.replace('%11\tfleet-owned\n', '')
      return { stdout: '' }
    },
  })
  assert.equal(result.confirmedGone, true)
  assert.deepEqual(killed, [['-t', '%11']])
  assert.equal(rows, '%12\tfleet-owned\n%20\tfleet-other\n')
})

test('kill-pane success is insufficient when the follow-up still sees the pane', async () => {
  const result = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async (_socket, operation) => ({ stdout: operation === 'list-panes' ? '%11\tfleet-owned\n' : '' }),
  })
  assert.equal(result.confirmedGone, false)
  assert.match(result.reason, /remains after kill-pane/)
})

test('an ownership mismatch or failed probe never authorizes killing another pane', async () => {
  const mismatch = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async (_socket, operation) => {
      assert.equal(operation, 'list-panes')
      return { stdout: '%11\tfleet-other\n' }
    },
  })
  assert.equal(mismatch.confirmedGone, false)
  const unknown = await terminateOwnedTmuxPane({ session: 'fleet-owned', paneId: '%11' }, {
    tmuxExec: async () => { throw new Error('tmux timed out') },
  })
  assert.equal(unknown.confirmedGone, false)
  assert.match(unknown.reason, /timed out/)
})

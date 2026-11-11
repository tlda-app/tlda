import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createPreviewRefreshScheduler } from './build-dispatch.mjs'

test('Preview serializes refreshes, retains only the latest queued revision, and continues after failure', async () => {
  const calls = []
  const errors = []
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let completed
  const done = new Promise(resolve => { completed = resolve })
  const schedule = createPreviewRefreshScheduler(async (project, revision) => {
    calls.push([project, revision])
    if (revision === 'first') {
      await blocked
      throw new Error('receiver unavailable')
    }
    if (project === 'chapter') completed()
  }, message => errors.push(message))

  schedule('deck', 'first')
  assert.deepEqual(calls, [], 'publication returns before Preview work starts')
  await nextTurn()
  schedule('deck', 'intermediate')
  schedule('chapter', 'chapter-revision')
  schedule('deck', 'latest')
  await nextTurn()
  assert.deepEqual(calls, [['deck', 'first']], 'only one refresh may run at once')
  release()
  await done
  assert.deepEqual(calls, [['deck', 'first'], ['deck', 'latest'], ['chapter', 'chapter-revision']])
  assert.equal(errors.length, 1)
  assert.match(errors[0], /deck@first: refresh failed, build stands: receiver unavailable/)

  schedule('deck', 'after-idle')
  await nextTurn()
  assert.deepEqual(calls.at(-1), ['deck', 'after-idle'])
})

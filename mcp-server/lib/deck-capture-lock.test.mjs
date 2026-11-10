import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withDeckCaptureLock } from './document-reader.mjs'

// Nov 9, 10:17 PM: three agents captured nsw-precision-nov05 at once; one
// box-wide lock made the third wait about four minutes and fail with
// "Lock file is already being held", naming nobody.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('captures of different deck builds run side by side', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events = []
  const run = (key, name) => withDeckCaptureLock(dir, async () => {
    events.push(`${name} start`)
    await sleep(400)
    events.push(`${name} end`)
  }, { key })
  await Promise.all([run('deck-a', 'a'), run('deck-b', 'b')])
  assert.deepEqual(events.slice(0, 2).sort(), ['a start', 'b start'], `both started before either ended: ${events.join(', ')}`)
})

test('a capture of the same deck build that gives up says who holds the lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Hold the file lock from a separate in-process chain key is the same, so
  // the second waiter queues in-process; a distinct key on the file shows
  // the cross-process case, which is what agents hit.
  let release
  const holding = withDeckCaptureLock(dir, () => new Promise(resolve => { release = resolve }), {
    key: 'deck-a', owner: { agent: 'fleet:holder', project: 'nsw-precision-nov05', slides: '1,2,3' },
  })
  await sleep(200)
  const { withDeckCaptureLock: otherProcessLock } = await import(`./document-reader.mjs?other=${Date.now()}`)
  await assert.rejects(
    otherProcessLock(dir, async () => {}, { key: 'deck-a', waitMs: 1500 }),
    err => {
      assert.match(err.message, /still held after waiting \d+ s/)
      assert.match(err.message, /held by fleet:holder \(pid \d+\) capturing nsw-precision-nov05 slides 1,2,3, since \S+ \(\d+ s ago\)/)
      return true
    },
  )
  release()
  await holding
})

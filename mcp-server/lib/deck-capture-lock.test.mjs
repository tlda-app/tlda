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

// Nov 10, 10:29 PM: four headless runners at once put the Mini's load at 43
// on 10 cores and their clones missed the walk's fragment answers.
test('the headless runner slots let two captures run and make a third wait', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let running = 0
  let most = 0
  const run = () => withDeckCaptureLock(dir, async () => {
    running++
    most = Math.max(most, running)
    await sleep(600)
    running--
  }, { key: 'runner', slots: 2 })
  await Promise.all([run(), run(), run()])
  assert.equal(most, 2)
})

test('a runner that waits out every slot names each holder', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let release
  const held = new Promise(resolve => { release = resolve })
  const holders = [1, 2].map(n => withDeckCaptureLock(dir, () => held, {
    key: 'runner', slots: 2, owner: { agent: `fleet:holder-${n}`, project: 'nsw-precision-nov05', slides: String(n) },
  }))
  await sleep(300)
  await assert.rejects(
    withDeckCaptureLock(dir, async () => {}, { key: 'runner', slots: 2, waitMs: 1500 }),
    err => {
      assert.match(err.message, /All 2 headless capture slots on this box were still held after waiting \d+ s/)
      assert.match(err.message, /fleet:holder-1 \(pid \d+\) capturing nsw-precision-nov05 slides 1/)
      assert.match(err.message, /fleet:holder-2 \(pid \d+\) capturing nsw-precision-nov05 slides 2/)
      return true
    },
  )
  release()
  await Promise.all(holders)
})

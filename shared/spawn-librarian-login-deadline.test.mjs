import assert from 'node:assert/strict'
import test from 'node:test'

import { SpawnLibrarian } from './spawn-librarian.ts'

// A clock and timers the test advances by hand.
function clock() {
  let now = 0
  let timers = []
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t },
    clearTimeoutFn: t => { timers = timers.filter(x => x !== t) },
    // Steps through each due timer at its own time, so a timer set inside a
    // callback is scheduled from that moment.
    advance(ms) {
      const end = now + ms
      for (;;) {
        const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        timers = timers.filter(t => t !== due)
        now = due.at
        due.fn()
      }
      now = end
    },
  }
}

const settled = async promise => {
  let value = 'pending'
  promise.then(v => { value = v })
  await new Promise(resolve => setImmediate(resolve))
  return value
}

test('a login after the deadline still completes the spawn: the deadline only notifies', async () => {
  const c = clock()
  const late = []
  const librarian = new SpawnLibrarian({ loginDeadlineMs: 60_000, ...c, onLateLogin: agent => late.push(agent.id) })
  let deadlineNotices = 0
  const wait = librarian.awaitLogin({ id: 'fleet:muse', name: 'muse', onDeadline: () => { deadlineNotices += 1 } })
  c.advance(60_000)
  assert.equal(deadlineNotices, 1)
  assert.equal(await settled(wait), 'pending', 'the deadline does not fail the spawn')
  c.advance(32_000)
  librarian.observeLogin({ id: 'fleet:muse' })
  assert.deepEqual(await settled(wait), { ok: true, agent: { id: 'fleet:muse' } })
  assert.deepEqual(late, ['fleet:muse'])
})

test('a login before the deadline completes without a notice', async () => {
  const c = clock()
  const librarian = new SpawnLibrarian({ loginDeadlineMs: 60_000, ...c })
  let deadlineNotices = 0
  const wait = librarian.awaitLogin({ id: 'fleet:a', name: 'a', onDeadline: () => { deadlineNotices += 1 } })
  c.advance(10_000)
  librarian.observeLogin({ id: 'fleet:a' })
  c.advance(120_000)
  assert.equal(deadlineNotices, 0)
  assert.equal((await settled(wait)).ok, true)
})

test('a launch that never logs in fails with login-timeout five minutes past the deadline', async () => {
  const c = clock()
  const librarian = new SpawnLibrarian({ loginDeadlineMs: 60_000, ...c })
  const wait = librarian.awaitLogin({ id: 'fleet:stuck', name: 'stuck' })
  c.advance(60_000 + 5 * 60_000 - 1)
  assert.equal(await settled(wait), 'pending')
  c.advance(1)
  assert.deepEqual(await settled(wait), { ok: false, reason: 'login-timeout' })
})

test('a real launch failure past the deadline still settles at once', async () => {
  const c = clock()
  const librarian = new SpawnLibrarian({ loginDeadlineMs: 60_000, ...c })
  const wait = librarian.awaitLogin({ id: 'fleet:dead', name: 'dead' })
  c.advance(70_000)
  librarian.failPending('fleet:dead', 'launch-failed')
  assert.deepEqual(await settled(wait), { ok: false, reason: 'launch-failed' })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshotResources } from './html-snapshot-resources.mjs'

// A document whose frame loads at once, so withDocument reaches its read callback.
function harness() {
  const timers = []
  const cleared = []
  const host = {
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id },
    clearTimeout: id => { cleared.push(id) },
    requestAnimationFrame: fn => fn(),
  }
  const frame = {
    style: {}, isConnected: true,
    setAttribute() {}, remove() {},
    contentDocument: { fonts: Object.assign([], { ready: Promise.resolve() }) },
    addEventListener(type, fn) { if (type === 'load') queueMicrotask(fn) },
  }
  const doc = { createElement: () => frame, body: { appendChild() {} } }
  return { timers, cleared, run: read => snapshotResources(host, () => {}).withDocument(doc, '<p>x</p>', { cssW: 100 }, read) }
}

test('a read may restart the deadline once, and the restart replaces the running timer', async () => {
  const { timers, cleared, run } = harness()
  await run((_doc, _frame, restartDeadline) => restartDeadline(180_000))
  assert.deepEqual(timers.map(timer => timer.ms), [60_000, 180_000])
  assert.ok(cleared.includes(1), 'the first timer is cleared when the deadline restarts')
})

test('a second restart is refused, so a loop cannot postpone the deadline for ever', async () => {
  const { run } = harness()
  await assert.rejects(run((_doc, _frame, restartDeadline) => { restartDeadline(1000); restartDeadline(1000) }), /only once/)
})

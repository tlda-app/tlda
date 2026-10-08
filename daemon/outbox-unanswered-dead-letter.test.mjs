// An unanswered row must eventually retire. The inflight-deadline release used
// to record the server's silence and re-offer forever: unanswered_count climbed
// and nothing read it, so a wedged server (or a poison row) pinned delivery
// slots without bound. On 2026-10-08 the control lane sat at its 100-slot cap
// for 15 straight minutes with zero acks while 2,169 rpc-replies cycled, some
// of them first created six days earlier.
//
// The policy: a row is dead-lettered once it has been released unanswered
// maxUnanswered times AND is older than minUnansweredAgeMs. Ten minutes of
// silence is already far past any live caller (rpc callers time out in
// seconds), and the one-hour age floor means a recent row can never retire
// even if the counter misbehaves. Retirement excludes the row from pending;
// the payload stays in the dead-lettered row, never deleted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DaemonOutbox } from './outbox.mjs'
import { DaemonDeliveryRuntime } from './delivery-runtime.mjs'

const DEADLINE_MS = 120_000
const HOUR_MS = 3_600_000
const T0 = Date.parse('2026-10-08T04:00:00.000Z')

function harness(t, { maxUnanswered = 5, minUnansweredAgeMs = HOUR_MS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-unanswered-deadletter-'))
  // One clock for both halves: the outbox stamps created_at from it and the
  // runtime measures age against it, so age math is exact.
  const clock = { ms: T0 }
  const outbox = new DaemonOutbox(join(dir, 'outbox.sqlite'), { clock: () => new Date(clock.ms).toISOString() })
  const sent = []
  const warnings = []
  const deadLetters = []
  const delivery = new DaemonDeliveryRuntime({
    outbox,
    send: message => { sent.push(message); return true },
    isConnected: () => true,
    isReady: () => true,
    log: { info: () => {}, warn: m => warnings.push(m) },
    onDeadLetter: (payload, id) => deadLetters.push({ payload, id }),
    inflightDeadlineMs: DEADLINE_MS,
    flushByteBudget: 1_048_576,
    maxUnanswered,
    minUnansweredAgeMs,
    now: () => clock.ms,
  })
  t.after(() => {
    delivery.dispose()
    outbox.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, clock, outbox, delivery, sent, warnings, deadLetters }
}

const REPLY = () => ({ type: 'rpc-reply', id: 'rpc-test-1', result: { ok: true } })

test('a row silent past both bounds is dead-lettered with its evidence, not re-offered', t => {
  const { clock, outbox, delivery, sent, warnings, deadLetters } = harness(t)
  delivery.send(REPLY())
  delivery.flushDurable()
  assert.equal(sent.length, 1)
  const [id] = outbox.pending(10).map(r => r.id)

  // Four quick releases: count under the bound, row still live.
  for (let pass = 0; pass < 4; pass++) {
    clock.ms += DEADLINE_MS + 1
    delivery.flushDurable()
  }
  assert.equal(outbox.get(id).unansweredCount, 4)
  assert.equal(outbox.get(id).deadLetteredAt, null)
  assert.equal(sent.length, 5)

  // Past the hour mark the fifth silence retires it.
  clock.ms += 55 * 60_000
  delivery.flushDurable()

  const row = outbox.get(id)
  assert.equal(row.unansweredCount, 5)
  assert.ok(row.deadLetteredAt, 'the fifth silence past the age floor must retire the row')
  assert.match(row.deadLetterReason || '', /unanswered 5 times/)
  assert.match(row.deadLetterReason || '', /2026-10-08T04:00:00\.000Z/, 'the reason must carry created_at')
  assert.match(row.deadLetterReason || '', /1h0?3m/, 'the reason must carry the age at decision')
  assert.deepEqual(outbox.pending(10).map(r => r.id), [], 'a retired row leaves the pending window')
  assert.equal(sent.length, 5, 'a retired row must not be offered again')
  assert.equal(deadLetters.length, 1)
  assert.equal(deadLetters[0].id, id)
  assert.ok(warnings.some(w => /dead-lettered/.test(w) && w.includes(id)),
    `retirement must be loud and name the row, got ${JSON.stringify(warnings)}`)

  clock.ms += DEADLINE_MS + 1
  delivery.flushDurable()
  assert.equal(sent.length, 5, 'retirement is stable across further flushes')
  assert.equal(outbox.get(id).unansweredCount, 5, 'a retired row records no further silence')
})

test('the age floor protects a recent row no matter how high the count', t => {
  const { clock, outbox, delivery, sent } = harness(t)
  delivery.send(REPLY())
  delivery.flushDurable()
  const [id] = outbox.pending(10).map(r => r.id)

  // Five releases in ten minutes: count met, age not.
  for (let pass = 0; pass < 5; pass++) {
    clock.ms += DEADLINE_MS + 1
    delivery.flushDurable()
  }

  const row = outbox.get(id)
  assert.equal(row.unansweredCount, 5)
  assert.equal(row.deadLetteredAt, null, 'a ten-minute-old row must survive even at count 5')
  assert.deepEqual(outbox.pending(10).map(r => r.id), [id])
  assert.equal(sent.length, 6, 'initial offer plus five re-offers')
})

test('recordUnanswered returns the accumulated count, 0 for a missing row', t => {
  const { outbox, delivery } = harness(t)
  delivery.send(REPLY())
  delivery.flushDurable()
  const [id] = outbox.pending(10).map(r => r.id)

  assert.equal(outbox.recordUnanswered(id), 1)
  assert.equal(outbox.recordUnanswered(id), 2)
  assert.equal(outbox.recordUnanswered('no-such-row'), 0)
})

test('the unanswered policy bounds are required and validated', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-unanswered-deadletter-ctor-'))
  const outbox = new DaemonOutbox(join(dir, 'outbox.sqlite'))
  try {
    for (const bad of [0, -1, 1.5, Number.NaN, '5']) {
      assert.throws(() => new DaemonDeliveryRuntime({
        outbox, send: () => true, isConnected: () => true, isReady: () => true,
        inflightDeadlineMs: DEADLINE_MS, flushByteBudget: 1_048_576, maxUnanswered: bad,
      }), /maxUnanswered/, `maxUnanswered=${JSON.stringify(bad)} must throw`)
    }
    for (const bad of [-1, Number.NaN, 'x']) {
      assert.throws(() => new DaemonDeliveryRuntime({
        outbox, send: () => true, isConnected: () => true, isReady: () => true,
        inflightDeadlineMs: DEADLINE_MS, flushByteBudget: 1_048_576, minUnansweredAgeMs: bad,
      }), /minUnansweredAgeMs/, `minUnansweredAgeMs=${JSON.stringify(bad)} must throw`)
    }
  } finally {
    outbox.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

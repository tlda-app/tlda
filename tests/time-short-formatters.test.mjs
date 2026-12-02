// timeShort was the largest main-thread hot spot in Skip's own browser
// profiles (Nov 29 - Dec 2): each Date#toLocaleString(locales, options) call
// builds a new Intl.DateTimeFormat. It now formats with one formatter per
// output shape, and must produce exactly what those calls produced.
import assert from 'node:assert/strict'
import test from 'node:test'
import { timeShort } from '../shared/time-short.mjs'

// The implementation it replaces, verbatim, as the reference.
function reference(ts, now = new Date(), { seconds = false } = {}) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const time = { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return d.toLocaleTimeString([], time)
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleString([], { month: 'short', day: 'numeric', ...time })
  return d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', ...time })
}

test('the same strings as the per-call locale formatting, for today, this year and older, with and without seconds', () => {
  const now = new Date('2026-12-02T15:30:00')
  const stamps = [now.getTime(), now.getTime() - 3_600_000, new Date('2026-12-02T00:00:05').getTime(), new Date('2026-03-01T09:07:00').getTime(),
    new Date('2025-12-31T23:59:59').getTime(), new Date('2019-07-04T12:00:00').getTime(), 0, NaN, 'not a date', '2026-11-30T08:00:00Z']
  for (const ts of stamps) for (const seconds of [false, true]) {
    assert.equal(timeShort(ts, now, { seconds }), reference(ts, now, { seconds }), `${ts} seconds=${seconds}`)
  }
})

test('formatting does not build a locale formatter per call', () => {
  const calls = { n: 0 }
  const saved = [Date.prototype.toLocaleString, Date.prototype.toLocaleTimeString, Date.prototype.toLocaleDateString]
  Date.prototype.toLocaleString = function (...a) { calls.n++; return saved[0].apply(this, a) }
  Date.prototype.toLocaleTimeString = function (...a) { calls.n++; return saved[1].apply(this, a) }
  Date.prototype.toLocaleDateString = function (...a) { calls.n++; return saved[2].apply(this, a) }
  try {
    const now = new Date('2026-12-02T15:30:00')
    for (let i = 0; i < 500; i++) timeShort(now.getTime() - i * 86_400_000, now)
  } finally {
    ;[Date.prototype.toLocaleString, Date.prototype.toLocaleTimeString, Date.prototype.toLocaleDateString] = saved
  }
  assert.equal(calls.n, 0)
})

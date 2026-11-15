// A very common term costs what it matches, not what it returns: ranking scores
// every match before picking a page. `the` measured 9,919ms through the real
// search surface where a rare term is under a second.
//
// `searchAll` now probes for a dense term and tries a recent window first,
// because a `since` bound becomes a rowid range on the match side. These tests
// are about the two properties that make that safe rather than about the speed,
// which no fixture can show:
//
//   - a term that is NOT dense must take exactly the path it took before, so
//     the common case cannot be slowed or altered by the probe;
//   - a windowed pass that finds ANY rows returns them immediately with
//     `autoWindowSince` (`older results: before <from>`) instead of widening
//     into a slow scan, while an EMPTY window widens to the next window and
//     then to the unbounded query so older-only matches are never lost.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'

const NOW = '2026-09-19T12:00:00.000Z'

async function withStore(testFn) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-dense-term-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    store.upsertAgent({ id: 'fleet:a', friendly_name: 'a', labels: [], registered_at: NOW, last_seen: NOW })
    await testFn(store)
  } finally {
    store.close?.()
    await rm(dir, { recursive: true, force: true })
  }
}

// Record what the wrapper asked for, without changing what it returns.
function traceWindows(store) {
  const calls = []
  const real = store._searchAllOnce.bind(store)
  store._searchAllOnce = (query, options = {}) => {
    calls.push(options.since ?? null)
    return real(query, options)
  }
  return calls
}

test('a term that is not dense runs the query unchanged, once', () => withStore(async (store) => {
  const calls = traceWindows(store)
  store.searchAll('anchoredViewportGeometry', { limit: 5 })

  assert.equal(calls.length, 1, 'one pass, no windowing')
  assert.equal(calls[0], null, 'and no window was imposed on it')
}))

test('an explicit since is left alone — the caller already chose a window', () => withStore(async (store) => {
  const calls = traceWindows(store)
  store.searchAll('anything', { limit: 5, since: '2026-09-01T00:00:00.000Z' })

  assert.equal(calls.length, 1)
  assert.equal(calls[0], '2026-09-01T00:00:00.000Z', 'the caller\'s window, not ours')
}))

test('a dense term tries a window and falls back when the page is short', () => withStore(async (store) => {
  // Force the dense verdict rather than seeding 20,001 rows: what is under test
  // is what the wrapper DOES when a term is dense, not how it decides.
  store._termIsDense = () => true
  const calls = traceWindows(store)
  const rows = store.searchAll('sparse-term-with-no-matches', { limit: 5 })

  // Windows are tried newest-first, then the unbounded query runs because no
  // window filled the page. The last call carries no window at all.
  assert.ok(calls.length >= 2, `expected a widening sequence, got ${calls.length} call(s)`)
  assert.equal(calls.at(-1), null, 'the final pass must be unbounded, or narrowing could lose rows')
  assert.ok(calls.slice(0, -1).every(Boolean), 'every earlier pass carried a window')
  assert.deepEqual(rows, [], 'and the answer is the unbounded query\'s answer')
}))

test('a dense term that fills the page early does not widen further', () => withStore(async (store) => {
  store._termIsDense = () => true
  const calls = traceWindows(store)
  // One row is enough to fill a page of one.
  store.recordEvent?.({ type: 'chat', from_id: 'fleet:a', text: 'dense filler text', timestamp: NOW })
  const real = store._searchAllOnce
  store._searchAllOnce = (query, options = {}) => {
    calls.push(options.since ?? null)
    return [{ id: 1, source: 'fleet' }]
  }
  const rows = store.searchAll('whatever', { limit: 1 })

  assert.equal(calls.length, 1, 'stopped at the first window that filled the page')
  assert.ok(calls[0], 'and that pass was windowed')
  assert.equal(rows.length, 1)
  store._searchAllOnce = real
}))

// The density DECISION was untested on purpose — the tests above force the
// verdict so they measure what the wrapper does with it. That left the decision
// itself unguarded, and its failure mode is silent: a term that should be
// windowed runs unbounded and simply looks like the slow search this replaced.
// These cover it by shrinking the probe rather than seeding 20,001 rows.
test('the density probe classifies by match count, not by luck', () => withStore(async (store) => {
  const realProbe = FleetStore.SEARCH_DENSE_TERM_PROBE
  FleetStore.SEARCH_DENSE_TERM_PROBE = 3
  try {
    // insertEventRecord, not chat(): chat schedules deferred writes that land
    // after the store closes, and the failure surfaces in whichever test runs
    // next rather than this one.
    const at = n => new Date(Date.parse(NOW) + n * 1000).toISOString()
    for (let i = 0; i < 5; i++) {
      store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: `widespread filler token qqzz ${i}`, timestamp: at(i) })
    }
    store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: 'singular needle wwxx', timestamp: at(99) })

    assert.equal(store._termIsDense('qqzz'), true, '5 matches against a probe of 3 is dense')
    assert.equal(store._termIsDense('wwxx'), false, '1 match against a probe of 3 is not')
    assert.equal(store._termIsDense('termthatappearsnowhere'), false, 'no matches is not dense')
  } finally {
    FleetStore.SEARCH_DENSE_TERM_PROBE = realProbe
  }
}))

test('a probe that cannot parse the query declines rather than throwing', () => withStore(async (store) => {
  // A malformed query is the real search's business to report; the probe must
  // not turn it into a 500 on the way past.
  assert.equal(store._termIsDense('"unclosed quote'), false)
  assert.equal(store._termIsDense(''), false)
}))

test('a dense term with < limit hits in 7d stops without widening to 90d and sets autoWindowSince', () => withStore(async (store) => {
  store._termIsDense = () => true
  const baseMs = Date.now()
  const recentTs = new Date(baseMs - 2 * 86400000).toISOString()
  const midTs = new Date(baseMs - 10 * 86400000).toISOString()
  const oldTs = new Date(baseMs - 120 * 86400000).toISOString()
  for (let i = 1; i <= 5; i++) {
    store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: `read back recent ${i}`, timestamp: recentTs })
  }
  store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: 'read back ten days ago', timestamp: midTs })
  store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: 'read back four months ago', timestamp: oldTs })

  const calls = []
  const real = store._searchAllOnce.bind(store)
  store._searchAllOnce = (query, options = {}) => {
    calls.push({ since: options.since ?? null, before: options.before ?? null })
    return real(query, options)
  }

  const page1 = store.searchAll('read back', { limit: 50 })
  assert.equal(calls.length, 1, '7d had 5 rows (< 50), so 90d and unbounded must NOT run')
  assert.equal(page1.length, 5)
  assert.ok(typeof page1.autoWindowSince === 'string' && page1.autoWindowSince.length > 0)
  assert.deepEqual(Object.keys(page1), ['0', '1', '2', '3', '4'], 'autoWindowSince stays non-enumerable on the Array')

  // Passing `before: page1.autoWindowSince` anchors the next 7d window at `before`
  // and finds the 10-day-old row without running 90d or duplicating page1.
  calls.length = 0
  const page2 = store.searchAll('read back', { limit: 50, before: page1.autoWindowSince })
  assert.equal(calls.length, 1, 'the 7d..14d slice had a match, so it stops in one bounded pass')
  assert.deepEqual(page2.map(r => r.text), ['read back ten days ago'])
  assert.ok(page2.autoWindowSince < page1.autoWindowSince)

  // Passing `before: page2.autoWindowSince` finds 0 in 7d and 0 in 90d, widens to
  // unbounded, and retrieves the 120-day-old row with no remaining continuation.
  calls.length = 0
  const page3 = store.searchAll('read back', { limit: 50, before: page2.autoWindowSince })
  assert.equal(calls.length, 3, '7d empty -> 90d empty -> unbounded pass')
  assert.equal(calls.at(-1).since, null)
  assert.deepEqual(page3.map(r => r.text), ['read back four months ago'])
  assert.equal(page3.autoWindowSince, undefined)
}))

test('an explicit since inside messageFilterAst is respected and never overridden by 7d auto-window', () => withStore(async (store) => {
  const { parseMessageFilter } = await import('../../shared/fleet-labels.mjs')
  store._termIsDense = () => true
  const baseMs = Date.now()
  const recentTs = new Date(baseMs - 2 * 86400000).toISOString()
  const twentyDaysAgo = new Date(baseMs - 20 * 86400000).toISOString()
  const thirtyDaysAgo = new Date(baseMs - 30 * 86400000).toISOString()
  store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: 'read back recent', timestamp: recentTs })
  store.insertEventRecord({ type: 'chat', from_id: 'fleet:a', text: 'read back twenty days ago', timestamp: twentyDaysAgo })

  const calls = traceWindows(store)
  const rows = store.searchAll('read back', {
    limit: 50,
    messageFilterAst: parseMessageFilter(`since:${thirtyDaysAgo}`),
  })
  assert.equal(calls.length, 1)
  assert.equal(rows.length, 2, 'caller asked for 30d; 7d auto-window must not clip out the 20d row')
  assert.equal(rows.autoWindowSince, undefined)
}))

import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { semanticSearchRequest, threadSearchRequest, threadSearchRequests } from '../src/fleet/thread-search-request.mjs'
import { fleetSearchLimit } from '../shared/fleet-search-limits.mjs'
import { semanticOperationDescriptor } from '../src/fleet/activity-render.mjs'

test('a recorded time-window thread read uses its page size and is accepted by the search receiver', () => {
  for (const page_size of [undefined, 40, 500, 10000]) {
    const request = threadSearchRequest({
      caller: 'fleet:reader', view: { agent: 'fleet:writer' },
      inspected: { since: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', page_size },
    }, null, 'document')
    assert.doesNotThrow(() => fleetSearchLimit(request.limit))
    assert.equal(request.limit, Math.min(page_size || 200, 500))
    assert.equal(request.filters.since, '2026-01-01T00:00:00.000Z')
    assert.equal(request.filters.before, '2026-01-02T00:00:00.000Z')
    assert.equal(request.filters.filterExpression, 'me <> fleet:writer')
  }
})

test('a folded thread replays every inspected page without exceeding the receiver limit', () => {
  const descriptor = semanticOperationDescriptor('tlda/thread', {
    agent: 'fleet:writer', page_size: 500,
    since: '2026-01-01T00:00:00Z', until: '2026-01-03T00:00:00Z',
    _semanticInspectedPages: [{ page_size: 500, since: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' }],
  }, '', '2026-01-04T00:00:00Z', 'fleet:reader')
  const requests = threadSearchRequests(descriptor, null, 'document')
  const rows = Array.from({ length: 800 }, (_, id) => ({
    id, timestamp: new Date(Date.UTC(2026, 0, 1) + id * 180000).toISOString(),
  }))
  const fetched = requests.flatMap(request => {
    assert.doesNotThrow(() => fleetSearchLimit(request.limit))
    return rows.filter(row => row.timestamp >= request.filters.since && row.timestamp < request.filters.before)
      .slice(-request.limit)
  })
  assert.equal(new Set(fetched.map(row => row.id)).size, 800)
  assert.equal(requests.length, 2)
})

test('folding pages does not change semantic identity or relative time anchors', () => {
  const input = { agent: 'fleet:writer', since: '1h', until: 'now', page_size: 40 }
  const plain = semanticOperationDescriptor('tlda/thread', input, '', '2026-01-03T00:00:00Z', 'fleet:reader')
  const folded = semanticOperationDescriptor('tlda/thread', {
    ...input, _semanticInspectedPages: [{ ...input, generatedAt: '2026-01-02T00:00:00Z' }],
  }, '', plain.generatedAt, plain.caller)
  assert.equal(plain.semanticKey, folded.semanticKey)
  assert.deepEqual(threadSearchRequests(folded, null, 'document').map(request => request.filters.before), [
    '2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
  ])
})

test('semanticSearchRequest auto-conjoins space-separated filters like MCP search and the search box', () => {
  const anchorMs = Date.parse('2026-11-15T06:00:00.000Z')
  const filterOnly = semanticSearchRequest({ query: 'from:skip type:chat' }, 25, 'doc', null, anchorMs)
  assert.equal(filterOnly.query, '')
  assert.equal(filterOnly.filters.filterExpression, 'from: skip & type:chat')
  assert.equal(filterOnly.filters.eventType, 'chat')

  const mixed = semanticSearchRequest({ query: 'from:skip "read back" type:chat since:1h' }, 25, null, null, anchorMs)
  assert.equal(mixed.query, 'read back')
  assert.equal(mixed.filters.filterExpression, 'from: skip & type:chat & since:2026-11-15T05:00:00.000Z')
  assert.equal(mixed.filters.eventType, 'chat')

  const olderPage = semanticSearchRequest({ query: 'read back & from:skip' }, 50, 'doc', '2026-11-08T08:05:15.000Z', anchorMs)
  assert.equal(olderPage.query, 'read back')
  assert.equal(olderPage.filters.filterExpression, 'from: skip')
  assert.equal(olderPage.filters.before, '2026-11-08T08:05:15.000Z')
})

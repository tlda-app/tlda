import assert from 'node:assert/strict'
import test from 'node:test'
import { threadSearchRequest } from '../src/fleet/thread-search-request.mjs'
import { fleetSearchLimit } from '../shared/fleet-search-limits.mjs'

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

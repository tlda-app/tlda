import assert from 'node:assert/strict'
import test from 'node:test'
import { fleetSearchLimit } from './fleet-search-limits.mjs'

test('search accepts a bounded page plus lookahead and refuses oversized wire requests', () => {
  assert.equal(fleetSearchLimit(), 50)
  assert.equal(fleetSearchLimit(501), 501)
  for (const limit of [0, -1, 1.5, 502, 10000, Infinity, NaN, '500']) {
    assert.throws(() => fleetSearchLimit(limit), /limit must be an integer/)
  }
})

// The historical document query runs on the fleet search child, under the
// client's per-request bound: a query that runs too long is cancelled by
// killing its child, and the search queued behind it still answers.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'

test('a long historical document query is interrupted, and the search queued behind it answers', { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-doc-history-interrupt-'))
  const dbPath = join(dir, 'fleet.db')
  const saved = {}
  for (const key of ['TLDA_SEARCH_TEST_BLOCK_MS', 'TLDA_SEARCH_TEST_BLOCK_METHODS', 'TLDA_SEARCH_QUERY_TIMEOUT_MS', 'TLDA_SEARCH_RECYCLE_LOG']) saved[key] = process.env[key]
  let client
  try {
    const writer = new FleetStore(dbPath, { taskDoc: false })
    await writer.close()
    // The child holds itself inside searchDocHistory for 10 s, as a slow
    // query does; the bound is 500 ms.
    process.env.TLDA_SEARCH_TEST_BLOCK_MS = '10000'
    process.env.TLDA_SEARCH_TEST_BLOCK_METHODS = 'searchDocHistory'
    process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '500'
    process.env.TLDA_SEARCH_RECYCLE_LOG = join(dir, 'search-recycles.log')
    const { FleetSearchClient } = await import('./fleet-search-client.mjs')
    client = new FleetSearchClient(dbPath, { workers: 1 })
    await client.ready()

    const started = Date.now()
    const slow = client.searchDocHistory('potential outcome distributions', { _requestContext: { requestId: 'slow' } })
    const behind = client.searchAll('', { limit: 1 })
    await assert.rejects(slow, /search timed out: the fleet search child did not answer searchDocHistory\(\) within 500ms/)
    const cancelledAfter = Date.now() - started
    assert.ok(cancelledAfter < 5000, `cancelled after ${cancelledAfter}ms, not after the 10 s the query would have run`)
    assert.ok(Array.isArray(await behind), 'the search queued behind it ran on the restarted child')
  } finally {
    await client?.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

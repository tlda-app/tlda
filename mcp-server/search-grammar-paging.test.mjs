// MCP `search` reads the browser search box's grammar, sends the box's request,
// and ends every page that may have more with a call that reads the rest.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'search-grammar-paging-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'search-grammar-paging-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: search-grammar-paging-test',
  '  values:',
  '    search-grammar-paging-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
const { buildFleetSearchFilters, parseSearchQuery } = await import('../shared/fleet-search-query.mjs')

const row = (i, extra = {}) => ({
  source: 'fleet', id: i, type: 'chat', timestamp: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(),
  from: 'fleet:a', fromName: 'ann', recipients: [], text: `row ${i}`, snippet: `row ${i}`, ...extra,
})

function stub(reply) {
  const calls = []
  __setFleetTransportForTest({
    ephemeral: async (operation, params) => {
      calls.push(params)
      return { context: {}, unresolvedNames: [], ...reply(params) }
    },
    durable: async operation => { throw new Error(`unexpected durable operation ${operation}`) },
  })
  return calls
}

test('a space between filter terms is read as `&`, as the search box reads it', async () => {
  const calls = stub(() => ({ results: [row(1)], page: { kept: 'rank' } }))
  const result = await handleFleetTool('search', { query: 'from:skip search type:chat' })
  assert.equal(result.isError, undefined, result.content[0].text)
  assert.match(result.content[0].text, /Read as: from:skip search & type:chat/)
  assert.equal(calls[0].filterExpression, 'from: skip & type:chat')
  assert.equal(calls[0].query, 'search')
})

test('MCP sends the request the search box sends for the same string', async () => {
  for (const query of ['from:skip search type:chat', 'type:agent & skip', 'skip', 'type:chat & involving: skip']) {
    const calls = stub(() => ({ results: [] }))
    await handleFleetTool('search', { query, limit: 100 })
    const parsed = parseSearchQuery(query, { autoConjoin: true })
    // FleetSearchShape's request, less the fields only one surface has.
    const box = { ...buildFleetSearchFilters(parsed.filters), query: parsed.query || '', limit: 100, historyOnly: !parsed.query }
    const sent = Object.fromEntries(Object.entries(calls[0]).filter(([key, value]) => value !== undefined && key !== 'me'))
    assert.deepEqual(sent, box, query)
  }
})

test('a full ranked page continues by cursor, and the cursor reads past the rows shown', async () => {
  const calls = stub(params => ({ results: Array.from({ length: params.limit }, (_, i) => row(i + 1)), page: { kept: 'rank' } }))
  const first = await handleFleetTool('search', { query: 'needle', limit: 3 })
  assert.match(first.content[0].text, /Next page: search\(\{ query: "needle", limit: 3, cursor: "3" \}\)/)
  const second = await handleFleetTool('search', { query: 'needle', limit: 3, cursor: '3' })
  assert.equal(calls[1].limit, 6, 'the cursor fetches past what was already shown')
  assert.match(second.content[0].text, /row 4/)
  assert.doesNotMatch(second.content[0].text, /row 3\b/)
  assert.match(second.content[0].text, /cursor: "6"/)
})

test('a full time-ordered page continues from its last row at the end the server kept', async () => {
  stub(() => ({ results: [row(9), row(8), row(7)], page: { kept: 'newest' } }))
  const newest = await handleFleetTool('search', { query: 'from:skip', limit: 3 })
  assert.match(newest.content[0].text, /before: "2026-11-01T00:00:07\.001Z"/)
  stub(() => ({ results: [row(9), row(8), row(7)], page: { kept: 'oldest' } }))
  const oldest = await handleFleetTool('search', { query: 'from:skip', since: '2026-11-01T00:00:00.000Z', limit: 3 })
  assert.match(oldest.content[0].text, /since: "2026-11-01T00:00:08\.999Z"/)
})

test('rows cut by the output budget are named and continue from the last row shown', async () => {
  const big = 'x'.repeat(9000)
  stub(() => ({ results: [1, 2, 3, 4].map(i => row(i, { snippet: big })), page: { kept: 'rank' } }))
  const result = await handleFleetTool('search', { query: 'needle', limit: 20 })
  const text = result.content[0].text
  assert.match(text, /fetched result\(s\) were not shown/)
  const shown = (text.match(/\[fleet\] \[chat\]/g) || []).length
  assert.ok(shown > 0 && shown < 4)
  assert.match(text, new RegExp(`cursor: "${shown}"`))
})

test('CONTROL: a page that is not full carries no continuation', async () => {
  stub(() => ({ results: [row(1)], page: { kept: 'rank' } }))
  const result = await handleFleetTool('search', { query: 'needle', limit: 3 })
  assert.doesNotMatch(result.content[0].text, /Next page|reads them/)
})

test('a cursor on a time-ordered read is refused with what to use instead', async () => {
  stub(() => ({ results: [] }))
  const result = await handleFleetTool('search', { query: 'from:skip', cursor: '3' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /since: or before:/)
})

test('an auto-windowed dense page shorter than limit emits the exact before continuation', async () => {
  const windowFrom = '2026-11-08T08:05:15.000Z'
  const calls = stub(() => ({
    results: [row(1), row(2)],
    page: { kept: 'rank', autoWindowSince: windowFrom, nextBefore: windowFrom, morePossible: true },
    autoWindowSince: windowFrom,
    nextBefore: windowFrom,
    morePossible: true,
  }))
  const first = await handleFleetTool('search', { query: 'read back & from:skip', limit: 50 })
  const text = first.content[0].text
  assert.match(text, /since 2026-11-08T08:05:15\.000Z \(auto-window\)/)
  assert.match(text, /older results: before 2026-11-08T08:05:15\.000Z/)
  assert.match(text, /search\(\{ query: "read back & from:skip", before: "2026-11-08T08:05:15\.000Z", limit: 50 \}\)/)
  assert.doesNotMatch(text, /This page is full/)

  // If a caller paged by cursor to the end of an auto-window, slicing to 0 rows
  // still directs them to `before: windowFrom` instead of claiming no results.
  const pastWindow = await handleFleetTool('search', { query: 'read back & from:skip', limit: 2, cursor: '2' })
  assert.match(pastWindow.content[0].text, /older results: before 2026-11-08T08:05:15\.000Z/)
  assert.match(pastWindow.content[0].text, /before: "2026-11-08T08:05:15\.000Z"/)
  assert.doesNotMatch(pastWindow.content[0].text, /cursor:/)
  assert.equal(calls.length, 2)
})

// thread(..., output: <file>) reads the whole range into the file. Without a
// file, a long range costs a call per 25,000-byte page; a file has no context
// budget, so the read walks every page itself, as inbox drain does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'thread-output-range-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'thread-output-range-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: thread-output-range-test',
  '  values:',
  '    thread-output-range-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
const { withToolOutput } = await import('./lib/tool-output.mjs')

// Two messages share each timestamp, so a page boundary can fall between them.
const ROWS = Array.from({ length: 450 }, (_, i) => ({
  id: 1000 + i, type: 'chat', source: 'fleet',
  from: i % 2 ? 'fleet:skip' : 'fleet:test-agent', recipients: [i % 2 ? 'fleet:test-agent' : 'fleet:skip'],
  text: `message m${1000 + i}m ${'words '.repeat(50)}`,
  timestamp: new Date(Date.UTC(2026, 10, 1) + Math.floor(i / 2) * 60_000).toISOString(),
  metadata: null,
}))

function installTransport(rows) {
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      if (operation === 'fleet-search') {
        const since = payload.since ? new Date(payload.since).getTime() : -Infinity
        return { results: rows.filter(r => new Date(r.timestamp).getTime() >= since).slice(0, payload.limit), unresolvedNames: [] }
      }
      if (operation === 'resolve-agent') return { agent: null }
      if (operation === 'store-agents-by-ids') return []
      return {}
    },
    durable: async () => { throw new Error('thread must not send a durable operation') },
  })
}

const ids = text => [...text.matchAll(/message m(\d+)m/g)].map(m => Number(m[1]))
const call = withToolOutput(request => handleFleetTool(request.params.name, request.params.arguments, { deliverToolOutput: request.deliverToolOutput }))

async function pagedRead(args) {
  const seen = []
  let since
  for (let calls = 0; calls < 100; calls++) {
    const text = (await handleFleetTool('thread', { ...args, ...(since ? { since } : {}) })).content[0].text
    for (const id of ids(text)) if (!seen.includes(id)) seen.push(id)
    const next = text.match(/END OF PAGE, NOT END OF RANGE[\s\S]*since: "([^"]+)"/)
    if (!next) return { seen, calls: calls + 1 }
    since = next[1]
  }
  throw new Error('paged read did not finish')
}

test('output to a file holds the whole range the paged reads return, in order, once each', async () => {
  installTransport(ROWS)
  const paged = await pagedRead({ agent: 'fleet:skip' })
  assert.ok(paged.calls > 3, `the range should span several pages; it took ${paged.calls}`)
  assert.deepEqual(paged.seen, ROWS.map(r => r.id))

  const destination = join(CONFIG_DIR_FIXTURE, 'thread.md')
  const result = await call({ params: { name: 'thread', arguments: { agent: 'fleet:skip', output: destination } } })
  assert.equal(result.content[0].text, destination)
  const file = readFileSync(destination, 'utf8')
  assert.deepEqual(ids(file), paged.seen)
  assert.match(file, /^450 messages across \d+ page\(s\)/)
  assert.doesNotMatch(file, /END OF PAGE|get the next page|More messages exist/)
})

test('a range past the cap ends with the continuation, not silently', async () => {
  const many = Array.from({ length: 5200 }, (_, i) => ({ ...ROWS[0], id: 10000 + i, text: `message m${10000 + i}m`,
    timestamp: new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString() }))
  installTransport(many)
  const destination = join(CONFIG_DIR_FIXTURE, 'capped.md')
  await call({ params: { name: 'thread', arguments: { agent: 'fleet:skip', output: destination } } })
  const file = readFileSync(destination, 'utf8')
  const got = ids(file)
  assert.ok(got.length >= 5000 && got.length < 5200, `wrote ${got.length}`)
  assert.match(file, /END OF PAGE, NOT END OF RANGE — the 5000-message cap for one file was reached\. Continue with\n`thread\(agent: "fleet:skip", since: "[^"]+"/)
})

test('without a file, thread still returns one page', async () => {
  installTransport(ROWS)
  const text = (await handleFleetTool('thread', { agent: 'fleet:skip' })).content[0].text
  assert.ok(ids(text).length < ROWS.length)
  assert.match(text, /END OF PAGE, NOT END OF RANGE/)
})

// Access to a file attachment follows message visibility (David's decision:
// tlda has no recipient authority). Whoever the inbox shows a message -- its
// recipients, its sender, the fleet-wide raised view of other agents' mail --
// gets its files: the upload, or, for a reader the server wrote a reader-fetch
// ref for, a verified local copy. The safety checks on that fetch (origin,
// path, no redirect, no userinfo, size and sha256) still hold. Synthetic events, inserted
// into a real FleetStore and read back through the same queries the server's
// my-task and raised-unread handlers use, so the rows have production shape.
// Fetch is stubbed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SERVER = 'http://127.0.0.1:1'
const fixture = mkdtempSync(join(tmpdir(), 'inbox-attachment-access-'))
process.env.FLEET_ID = 'fleet:reader'
process.env.TLDA_CONFIG_DIR = fixture
process.env.TLDA_ENV = 'inbox-attachment-access-test'
process.env.TLDA_INBOX_REFS_DIR = join(fixture, 'inbox-refs')
writeFileSync(join(fixture, 'daemon.yaml'), [
  'environments:',
  '  default: inbox-attachment-access-test',
  '  values:',
  '    inbox-attachment-access-test:',
  `      database: ${SERVER}`,
  `      store: ${SERVER}`,
  '      licenseKey: ""',
  '',
].join('\n'))

const bytes = Buffer.from('synthetic attachment bytes\n')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const UPLOAD = '/srv/tlda/uploads/1795000000000-dummy.bin'
const URL_ = `${SERVER}/api/file?path=${encodeURIComponent(UPLOAD)}`
const fetched = []
let respond = () => new Response(bytes)
globalThis.fetch = async (url, options = {}) => { fetched.push({ url: String(url), redirect: options.redirect, signal: options.signal }); return respond() }

const { resolveInboxMessage } = await import('./fleet-tools.mjs')
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
const store = new FleetStore(join(fixture, 'fleet.db'), { taskDoc: false })
test.after(() => store.close())
const resolvers = {
  resolveChipTokens: async text => ({ text, images: [] }),
  resolveTheoremRefs: text => text,
  resolveImages: async text => ({ text, images: [] }),
}
// Inserts the event and returns its row as the server would send it: from the
// reader's own inbox when the reader is a recipient, else from the raised view.
let tick = 0
async function event(refs, _id, { recipients = ['fleet:reader'], from = 'fleet:sender', att = {} } = {}) {
  const timestamp = new Date(Date.now() - 60_000 + ++tick).toISOString()
  const { id } = await store.insertEventRecord({ type: 'chat', timestamp, from, to: recipients, text: 'file {{att:0}}', unread: true,
    metadata: { priority: 'important', inline_attachments: [{ id: 0, type: 'file', name: 'dummy.bin', url: URL_, path: UPLOAD, sha256, size: bytes.length, ...att }], ...(refs ? { recipient_refs: refs } : {}) } }, { notify: false })
  const rows = recipients.includes('fleet:reader')
    ? store.getInboxDeliveriesLimited('fleet:reader', 200, 10_000_000)
    : store.getUnreadRaisedFleetWide(new Date(Date.now() - 3600_000).toISOString(), 100)
  const row = rows.find(r => Number(r.id) === Number(id))
  assert.ok(row, `event ${id} not returned by the real query`)
  return row
}
const readerFetchRef = { 'fleet:reader': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }
const refsFiles = () => { try { return readdirSync(process.env.TLDA_INBOX_REFS_DIR, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.name.startsWith('.')) } catch { return [] } }

test('a reader shown another agent\'s message in the raised view gets the upload; with no ref of its own, nothing is fetched', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(await event({ 'fleet:someone-else': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }, 9101, { recipients: ['fleet:someone-else'] }), resolvers)
  const all = JSON.stringify(resolved)
  assert.match(all, /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/, all)
  assert.doesNotMatch(all, /not available/)
  assert.deepEqual(fetched, [], 'another reader\'s ref starts no fetch here')
  assert.deepEqual(refsFiles(), [])
})

test('an authorized local reader still gets its daemon-materialized path', async () => {
  const local = join(fixture, 'daemon-wrote', 'dummy.bin')
  const resolved = await resolveInboxMessage(await event({ 'fleet:reader': { attachments: { 0: { state: 'available', localPath: local } } } }, 9102), resolvers)
  assert.match(JSON.stringify(resolved), new RegExp(local.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))
})

test('an authorized daemonless reader still fetches, verifies and gets its own path', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(await event({ 'fleet:reader': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }, 9103), resolvers)
  const all = JSON.stringify(resolved)
  const path = all.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*dummy\.bin)/)?.[1]
  assert.ok(path, all)
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), sha256)
  assert.equal(fetched.length, 1)
})

test('a human recipient with no ref of its own, beside an agent co-recipient that has one, still gets the upload', async () => {
  const resolved = await resolveInboxMessage(await event({ 'fleet:agent': { attachments: { 0: { state: 'available', localPath: '/elsewhere/dummy.bin' } } } }, 0, { recipients: ['fleet:reader', 'fleet:agent'] }), resolvers)
  assert.match(JSON.stringify(resolved), /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/)
})

test('a reader shown, in the raised view, an event addressed to a human gets the upload', async () => {
  fetched.length = 0
  const row = await event(null, 0, { recipients: ['fleet:david'] })
  assert.equal(row.to_json, undefined)
  assert.deepEqual(row.recipients, ['fleet:david'])
  const all = JSON.stringify(await resolveInboxMessage(row, resolvers))
  assert.match(all, /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/, all)
  assert.deepEqual(fetched, [])
})

test('the sender reading its own event in the raised view still gets the upload', async () => {
  const refs = { 'fleet:agent': { attachments: { 0: { state: 'available', localPath: '/elsewhere/dummy.bin' } } } }
  const resolved = await resolveInboxMessage(await event(refs, 0, { recipients: ['fleet:david', 'fleet:agent'], from: 'fleet:reader' }), resolvers)
  assert.match(JSON.stringify(resolved), /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/)
})

test("a local attachment's sender path is shown to whoever is shown the message", async () => {
  const local = { local: true, path: '/home/sender/private/dummy.bin' }
  for (const recipients of [['fleet:david'], ['fleet:reader']]) {
    const shown = JSON.stringify(await resolveInboxMessage(await event(null, 0, { recipients, att: local }), resolvers))
    assert.match(shown, /\/home\/sender\/private\/dummy\.bin/)
  }
})

test('a recipient of an event with no refs (an amend) still gets the upload as before', async () => {
  const resolved = await resolveInboxMessage(await event(null, 9105, { recipients: ['fleet:reader'] }), resolvers)
  assert.match(JSON.stringify(resolved), /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/)
})

test('the reader fetch follows no redirect, and a verified local copy is not downloaded again', async () => {
  fetched.length = 0
  const name = 'refetch.bin'
  const row = await event(readerFetchRef, 9106, { att: { name } })
  await resolveInboxMessage(structuredClone(row), resolvers)
  assert.deepEqual(fetched.map(f => f.redirect), ['error'])
  const again = await resolveInboxMessage(structuredClone(row), resolvers)
  assert.match(JSON.stringify(again), /inbox-refs[^"]*refetch\.bin/)
  assert.equal(fetched.length, 1, 'second read used the verified copy')
})

test('a URL carrying userinfo is refused before any fetch and is not echoed', async () => {
  fetched.length = 0
  const url = `http://user:secret@127.0.0.1:1/api/file?path=${encodeURIComponent(UPLOAD)}`
  const resolved = await resolveInboxMessage(await event(readerFetchRef, 9107, { att: { name: 'userinfo.bin', url } }), resolvers)
  const all = JSON.stringify(resolved)
  assert.match(all, /userinfo\.bin \(not delivered: the attachment is not a fleet-server upload; not fetched\)/)
  assert.doesNotMatch(all, /secret|api\/file/)
  assert.deepEqual(fetched, [])
})

test('an announced size that disagrees with the sender is refused before the body is read', async () => {
  fetched.length = 0
  let bodyRead = false
  respond = () => new Response(new ReadableStream({ pull(c) { bodyRead = true; c.enqueue(new Uint8Array(10)); c.close() } }, { highWaterMark: 0 }), { headers: { 'content-length': '999' } })
  try {
    const resolved = await resolveInboxMessage(await event(readerFetchRef, 9108, { att: { name: 'oversize.bin' } }), resolvers)
    assert.match(JSON.stringify(resolved), /oversize\.bin \(not delivered: attachment size mismatch before download/)
    assert.equal(bodyRead, false)
    assert.equal(refsFiles().some(e => e.name === 'oversize.bin'), false)
  } finally { respond = () => new Response(bytes) }
})

test('a body with no announced length is abandoned as soon as it passes the recorded size', async () => {
  fetched.length = 0
  let pulled = 0
  respond = () => new Response(new ReadableStream({ pull(c) { pulled++; if (pulled > 1000) return c.close(); c.enqueue(new Uint8Array(bytes.length)) } }, { highWaterMark: 0 }))
  try {
    const resolved = await resolveInboxMessage(await event(readerFetchRef, 9109, { att: { name: 'unannounced.bin' } }), resolvers)
    assert.match(JSON.stringify(resolved), /unannounced\.bin \(not delivered: attachment exceeds its recorded size during download/)
    assert.ok(pulled <= 3, `kept reading after the limit: ${pulled} chunks pulled`)
    assert.equal(refsFiles().some(e => e.name === 'unannounced.bin'), false)
  } finally { respond = () => new Response(bytes) }
})

// A recorded size that is not a byte count is no recorded size: the 25 MiB
// cap bounds the download. Read as NaN it passed every size comparison and the
// whole unannounced body was buffered before anything rejected it.
for (const size of ['abc', -1]) {
  test(`a recorded size of ${JSON.stringify(size)} is no size: an unannounced 40 MiB body stops at the 25 MiB cap`, async () => {
    fetched.length = 0
    const chunk = new Uint8Array(1024 * 1024)
    let pulled = 0
    respond = () => new Response(new ReadableStream({ pull(c) { if (pulled >= 40) return c.close(); pulled++; c.enqueue(chunk) } }, { highWaterMark: 0 }))
    try {
      const resolved = await resolveInboxMessage(await event(readerFetchRef, 9112, { att: { name: 'unsized.bin', size } }), resolvers)
      assert.match(JSON.stringify(resolved), /unsized\.bin \(not delivered: attachment exceeds its recorded size during download \(more than 26214400 bytes received\)/)
      assert.ok(pulled <= 27, `kept reading past the cap: ${pulled} MiB pulled of 40`)
      assert.equal(refsFiles().some(e => e.name === 'unsized.bin'), false)
    } finally { respond = () => new Response(bytes) }
  })
}

for (const [i, size] of ['abc', 1.5, true].entries()) {
  test(`a recorded size of ${JSON.stringify(size)} is not a byte count and does not stop a file within the cap from being delivered`, async () => {
    fetched.length = 0
    const name = `unsized-small-${i}.bin`
    const resolved = await resolveInboxMessage(await event(readerFetchRef, 9113 + i, { att: { name, size } }), resolvers)
    assert.doesNotMatch(JSON.stringify(resolved), new RegExp(`${name.replace('.', '\\.')} \\(not delivered`), JSON.stringify(resolved))
    assert.equal(refsFiles().some(e => e.name === name), true)
  })
}

test('the reader fetch carries its own size-scaled deadline, not the 10 s request timeout', async () => {
  const { readerFetchTimeoutMs } = await import('../shared/inbox-reference-materialization.mjs')
  fetched.length = 0
  await resolveInboxMessage(await event(readerFetchRef, 9110, { att: { name: 'deadline.bin' } }), resolvers)
  assert.equal(fetched.length, 1)
  assert.ok(fetched[0].signal instanceof AbortSignal, 'no deadline was passed, so fleetFetch would impose 10 s on the whole body')
  assert.equal(readerFetchTimeoutMs(0), 30_000)
  assert.equal(readerFetchTimeoutMs(25 * 1024 * 1024), 130_000)
  assert.equal(readerFetchTimeoutMs(1e12), 300_000)
})

test('a refused other-origin upload names both origins and nothing more of the URL', async () => {
  fetched.length = 0
  const url = `https://imac.example.test:8443/api/file?path=${encodeURIComponent(UPLOAD)}`
  const all = JSON.stringify(await resolveInboxMessage(await event(readerFetchRef, 9111, { att: { name: 'elsewhere.bin', url } }), resolvers))
  assert.match(all, /elsewhere\.bin \(not delivered: the attachment is on https:\/\/imac\.example\.test:8443, not this reader's fleet server http:\/\/127\.0\.0\.1:1; not fetched\)/, all)
  assert.doesNotMatch(all, /api\/file|uploads/)
  assert.deepEqual(fetched, [])
})

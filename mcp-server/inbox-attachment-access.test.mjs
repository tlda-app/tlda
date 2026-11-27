// A reader's inbox line for a file attachment reveals the file only to a
// recipient of it. A reader with no recipient ref (not addressed, a CC or a
// wiretap reader) gets the name and "not available": no /api/file URL, no
// server path, no fetched bytes. Synthetic events only; fetch is stubbed.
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
globalThis.fetch = async (url, options = {}) => { fetched.push({ url: String(url), redirect: options.redirect }); return respond() }

const { resolveInboxMessage } = await import('./fleet-tools.mjs')
const resolvers = {
  resolveChipTokens: async text => ({ text, images: [] }),
  resolveTheoremRefs: text => text,
  resolveImages: async text => ({ text, images: [] }),
}
const event = (refs, id, { recipients = ['fleet:reader'], att = {} } = {}) => ({
  id, type: 'chat', from: 'fleet:sender', text: 'file {{att:0}}', timestamp: '2026-11-27T13:00:00.000Z', recipients,
  metadata: { inline_attachments: [{ id: 0, type: 'file', name: 'dummy.bin', url: URL_, path: UPLOAD, sha256, size: bytes.length, ...att }], ...(refs ? { recipient_refs: refs } : {}) },
})
const readerFetchRef = { 'fleet:reader': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }
const refsFiles = () => { try { return readdirSync(process.env.TLDA_INBOX_REFS_DIR, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.name.startsWith('.')) } catch { return [] } }

test('a reader that is not a recipient gets the name and not-available: no URL, no path, no bytes', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(event({ 'fleet:someone-else': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }, 9101, { recipients: ['fleet:someone-else'] }), resolvers)
  const all = JSON.stringify(resolved)
  assert.doesNotMatch(all, /api\/file|uploads|1795000000000/, all)
  assert.match(all, /dummy\.bin \(not available to this reader\)/, all)
  assert.deepEqual(fetched, [])
  assert.deepEqual(refsFiles(), [])
})

test('an authorized local reader still gets its daemon-materialized path', async () => {
  const local = join(fixture, 'daemon-wrote', 'dummy.bin')
  const resolved = await resolveInboxMessage(event({ 'fleet:reader': { attachments: { 0: { state: 'available', localPath: local } } } }, 9102), resolvers)
  assert.match(JSON.stringify(resolved), new RegExp(local.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))
})

test('an authorized daemonless reader still fetches, verifies and gets its own path', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(event({ 'fleet:reader': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }, 9103), resolvers)
  const all = JSON.stringify(resolved)
  const path = all.match(/(\/[^\s"\\]*inbox-refs\/[^\s"\\]*dummy\.bin)/)?.[1]
  assert.ok(path, all)
  assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), sha256)
  assert.equal(fetched.length, 1)
})

test('a reader-fetch ref on an event the reader is not a recipient of starts no fetch', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(event(readerFetchRef, 9104, { recipients: ['fleet:someone-else'] }), resolvers)
  assert.match(JSON.stringify(resolved), /dummy\.bin \(not available to this reader\)/)
  assert.deepEqual(fetched, [])
})

test('a recipient of an event with no refs (an amend) still gets the upload as before', async () => {
  const resolved = await resolveInboxMessage(event(null, 9105, { recipients: ['fleet:reader'] }), resolvers)
  assert.match(JSON.stringify(resolved), /dummy\.bin: http:\/\/127\.0\.0\.1:1\/api\/file/)
})

test('the reader fetch follows no redirect, and a verified local copy is not downloaded again', async () => {
  fetched.length = 0
  const name = 'refetch.bin'
  await resolveInboxMessage(event(readerFetchRef, 9106, { att: { name } }), resolvers)
  assert.deepEqual(fetched.map(f => f.redirect), ['error'])
  const again = await resolveInboxMessage(event(readerFetchRef, 9106, { att: { name } }), resolvers)
  assert.match(JSON.stringify(again), /inbox-refs[^"]*refetch\.bin/)
  assert.equal(fetched.length, 1, 'second read used the verified copy')
})

test('a URL carrying userinfo is refused before any fetch and is not echoed', async () => {
  fetched.length = 0
  const url = `http://user:secret@127.0.0.1:1/api/file?path=${encodeURIComponent(UPLOAD)}`
  const resolved = await resolveInboxMessage(event(readerFetchRef, 9107, { att: { name: 'userinfo.bin', url } }), resolvers)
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
    const resolved = await resolveInboxMessage(event(readerFetchRef, 9108, { att: { name: 'oversize.bin' } }), resolvers)
    assert.match(JSON.stringify(resolved), /oversize\.bin \(not delivered: attachment size mismatch before download/)
    assert.equal(bodyRead, false)
    assert.equal(refsFiles().some(e => e.name === 'oversize.bin'), false)
  } finally { respond = () => new Response(bytes) }
})

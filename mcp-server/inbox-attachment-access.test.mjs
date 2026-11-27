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
globalThis.fetch = async url => { fetched.push(String(url)); return new Response(bytes) }

const { resolveInboxMessage } = await import('./fleet-tools.mjs')
const resolvers = {
  resolveChipTokens: async text => ({ text, images: [] }),
  resolveTheoremRefs: text => text,
  resolveImages: async text => ({ text, images: [] }),
}
const event = (refs, id) => ({
  id, type: 'chat', from: 'fleet:sender', text: 'file {{att:0}}', timestamp: '2026-11-27T13:00:00.000Z',
  metadata: { inline_attachments: [{ id: 0, type: 'file', name: 'dummy.bin', url: URL_, path: UPLOAD, sha256, size: bytes.length }], recipient_refs: refs },
})
const refsFiles = () => { try { return readdirSync(process.env.TLDA_INBOX_REFS_DIR, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && !e.name.startsWith('.')) } catch { return [] } }

test('a reader with no recipient ref gets the name and not-available: no URL, no path, no bytes', async () => {
  fetched.length = 0
  const resolved = await resolveInboxMessage(event({ 'fleet:someone-else': { attachments: { 0: { state: 'skipped', reader_fetch: true } } } }, 9101), resolvers)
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

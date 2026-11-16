// image-attachments.test.mjs — the photo slot: one shape, three operations.
//
// describe is pure text, materialize is stub-fs/fetch for every branch except
// the fetch-write (which lands in a real tmp root, the same way production
// lands in inbox-refs), and prune runs against real tmp dirs.
import assert from 'node:assert/strict'
import fs, { mkdtempSync, rmSync, writeFileSync, utimesSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  describeImageAttachment,
  extractImageRefAlts,
  imageContentBlock,
  isImageAttachment,
  materializeImageAttachment,
  resolveEventImages,
  substituteImageRefs,
} from './image-attachments.mjs'
import {
  maybePruneInboxRefs,
  pruneInboxRefs,
} from './inbox-reference-materialization.mjs'

test('isImageAttachment keys on image mime types, never on names', () => {
  assert.equal(isImageAttachment({ type: 'file', id: 0, mimeType: 'image/png' }), true)
  assert.equal(isImageAttachment({ type: 'file', id: 0, mimeType: 'IMAGE/JPEG' }), true)
  assert.equal(isImageAttachment({ type: 'file', id: 0, mimeType: 'application/pdf' }), false)
  assert.equal(isImageAttachment({ type: 'file', id: 0, name: 'plot.png' }), false)
  assert.equal(isImageAttachment({ type: 'file', id: 0, mimeType: 'image/png', broken: true }), false)
  assert.equal(isImageAttachment(null), false)
})

test('describeImageAttachment always carries an identity', () => {
  const full = describeImageAttachment({
    type: 'file', id: 3, name: 'plot.png', size: 49152,
    sha256: 'abc123def4567890', url: 'https://fleet.example/api/file?path=/uploads/1-plot.png',
    caption: 'Viewport after TOC click',
  })
  assert.equal(full, '[image: "Viewport after TOC click" | plot.png | 48KB | sha256:abc123def456 | https://fleet.example/api/file?path=/uploads/1-plot.png]')

  const minimal = describeImageAttachment({ type: 'file', id: 0, path: '/tmp/a.png', mimeType: 'image/png' })
  assert.equal(minimal, '[image: "attachment 0" | sha256:unrecorded | /tmp/a.png]')

  const folded = describeImageAttachment(
    { type: 'file', id: 1, name: 's.png', mimeType: 'image/png', caption: 'line one\nline two' },
  )
  assert.ok(!folded.includes('\n'), 'describe is a single line')
  assert.ok(folded.includes('"line one line two"'))
})

test('describeImageAttachment prefers caption, then alt, then name', () => {
  const att = { type: 'file', id: 2, name: 's.png', mimeType: 'image/png' }
  assert.ok(describeImageAttachment(att, { alt: 'the alt' }).includes('"the alt"'))
  assert.ok(describeImageAttachment({ ...att, caption: 'cap' }, { alt: 'the alt' }).includes('"cap"'))
  assert.ok(describeImageAttachment(att).includes('s.png'))
})

test('extractImageRefAlts harvests sender alts keyed by attachment id', () => {
  const alts = extractImageRefAlts('see ![the deck](image#4) and ![zoom](image#4) plus [docs](https://x)')
  assert.equal(alts.get('4'), 'the deck')
  assert.equal(extractImageRefAlts('no refs here').size, 0)
})

function stubFs({ exists = false } = {}) {
  return {
    existsSync: () => exists,
    readFileSync: () => { throw new Error('unreachable') },
    statSync: () => { throw new Error('unreachable') },
  }
}

test('materialize prefers the sender-local path', async () => {
  const att = { type: 'file', id: 0, local: true, path: '/s/plot.png', mimeType: 'image/png' }
  const r = await materializeImageAttachment(att, { fsImpl: stubFs({ exists: true }) })
  assert.deepEqual(r, { path: '/s/plot.png', mimeType: 'image/png' })
})

test('materialize reports pending instead of failing it', async () => {
  const att = { type: 'file', id: 7, name: 's.png', mimeType: 'image/png', url: 'https://fleet.example/f/1' }
  const metadata = { recipient_refs: { me: { attachments: { 7: { state: 'pending' } } } } }
  const r = await materializeImageAttachment(att, { readerId: 'me', metadata, fsImpl: stubFs() })
  assert.equal(r.state, 'pending')
})

test('materialize reads the daemon-materialized ref when available', async () => {
  const att = { type: 'file', id: 7, name: 's.png', mimeType: 'image/png', url: 'https://fleet.example/f/1' }
  const metadata = { recipient_refs: { me: { attachments: { 7: { state: 'available', localPath: '/r/s.png' } } } } }
  const r = await materializeImageAttachment(att, { readerId: 'me', metadata, fsImpl: stubFs({ exists: true }) })
  assert.deepEqual(r, { path: '/r/s.png', mimeType: 'image/png' })
})

test('materialize fetches the durable URL into the shared tree with sha check', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-img-mat-'))
  try {
    const bytes = Buffer.from('fake-image-bytes')
    const { sha256Buffer } = await import('./inbox-reference-materialization.mjs')
    const fetcher = async () => ({ ok: true, arrayBuffer: async () => bytes })
    const att = {
      type: 'file', id: 9, name: 'shot.png', mimeType: 'image/png',
      url: 'https://fleet.example/api/file?path=/uploads/9-shot.png',
      sha256: sha256Buffer(bytes),
    }
    const r = await materializeImageAttachment(att, {
      readerId: 'me', metadata: {}, eventId: 123, sourceAgent: 'fleet:a', fetcher, root,
      eventTimestamp: '2026-09-01T23:59:59.000Z',
    })
    assert.ok(r.path.startsWith(root), `landed in the shared tree, got ${r.path}`)
    assert.equal(r.mimeType, 'image/png')

    // And the bytes round-trip back out as a deliverable block.
    const { block, failure } = imageContentBlock(r.path, 'image/png', fs)
    assert.equal(failure, undefined)
    assert.equal(block.data, bytes.toString('base64'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('materialize refuses a sha mismatch rather than storing foreign bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-img-sha-'))
  try {
    const fetcher = async () => ({ ok: true, arrayBuffer: async () => Buffer.from('other-bytes') })
    const att = { type: 'file', id: 1, name: 's.png', mimeType: 'image/png', url: 'https://fleet.example/f/1', sha256: '0'.repeat(64) }
    const r = await materializeImageAttachment(att, { fetcher, root })
    assert.equal(r.state, 'failed')
    assert.match(r.reason, /sha256 mismatch/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveEventImages describes without delivering when asked', async () => {
  const atts = [
    { type: 'file', id: 0, name: 'a.png', mimeType: 'image/png', url: 'https://fleet.example/f/a' },
    { type: 'file', id: 1, name: 'notes.pdf', mimeType: 'application/pdf', url: 'https://fleet.example/f/b' },
  ]
  const r = await resolveEventImages(atts, { deliver: false })
  assert.equal(r.describes.length, 1, 'only the image is described; the pdf is not the photo slot')
  assert.equal(r.blocks.length, 0)
  assert.ok(r.describes[0].startsWith('[image:'))
  assert.equal(r.results.length, 1)
  assert.equal(r.results[0].att, atts[0])
})

test('substituteImageRefs swaps image refs for describe lines, nothing else', () => {
  const atts = [
    { type: 'file', id: 4, name: 'deck.png', mimeType: 'image/png', url: 'https://fleet.example/f/d' },
    { type: 'file', id: 5, name: 'notes.pdf', mimeType: 'application/pdf', url: 'https://fleet.example/f/n' },
  ]
  const byId = new Map([['4', '[image: "the deck" | deck.png]']])
  const { text, referencedIds } = substituteImageRefs(
    'see ![the deck](image#4) and ![paper](image#5) plus ![ext](https://x/y.png)',
    atts, byId,
  )
  assert.ok(text.includes('[image: "the deck" | deck.png]'), 'image ref substituted')
  assert.ok(text.includes('![paper](image#5)'), 'non-image attachment ref stays verbatim')
  assert.ok(text.includes('![ext](https://x/y.png)'), 'remote markdown stays verbatim')
  assert.deepEqual([...referencedIds], ['4'])
})

test('imageContentBlock refuses oversize images with a path to open', async () => {
  const { failure } = imageContentBlock('/x/big.png', 'image/png', {
    statSync: () => ({ size: 11 * 1024 * 1024 }),
    readFileSync: () => { throw new Error('must not read') },
  })
  assert.match(failure, /too large for inline delivery/)
  assert.match(failure, /open \/x\/big\.png/)
})

test('pruneInboxRefs deletes only files older than retention, keeps the marker', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-prune-'))
  try {
    const oldDir = join(root, 'agent', '2026-01-01', 'event-1')
    const newDir = join(root, 'agent', '2026-09-16', 'event-2')
    mkdirSync(oldDir, { recursive: true })
    mkdirSync(newDir, { recursive: true })
    const oldFile = join(oldDir, 'a.png')
    const newFile = join(newDir, 'b.png')
    const marker = join(root, '.last-prune')
    writeFileSync(oldFile, 'old-bytes')
    writeFileSync(newFile, 'new-bytes')
    writeFileSync(marker, 'x')
    const ancient = new Date('2026-01-02').getTime()
    utimesSync(oldFile, ancient / 1000, ancient / 1000)

    const r = pruneInboxRefs({ root, olderThanMs: 30 * 24 * 3600 * 1000, now: new Date('2026-09-16').getTime() })
    assert.equal(r.pruned, 1)
    assert.equal(r.bytes, 9)
    assert.equal(existsSync(oldFile), false)
    assert.equal(existsSync(newFile), true)
    assert.equal(existsSync(marker), true, 'the marker is never pruned')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('maybePruneInboxRefs gates on the daily marker and never throws', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-maybe-prune-'))
  try {
    writeFileSync(join(root, '.last-prune'), String(Date.now()))
    assert.equal(maybePruneInboxRefs({ root }), null, 'fresh marker skips the walk')
    assert.equal(maybePruneInboxRefs({ root: join(root, 'missing') })?.pruned ?? 0, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

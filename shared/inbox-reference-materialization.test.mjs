import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { materializeAttachmentBytes, sha256Buffer } from './inbox-reference-materialization.mjs'

function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tlda-materialization-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bytes = Buffer.from('verified attachment\n')
  return { root, bytes, eventId: 7, eventTimestamp: '2026-09-01T23:59:59.000Z',
    attachmentId: 0, sourceAgent: 'fleet:sender', name: 'proof.txt',
    expectedSize: bytes.length, expectedSha256: sha256Buffer(bytes) }
}

test('event date fixes the path and an existing verified file is not rewritten', async t => {
  const input = setup(t)
  const first = await materializeAttachmentBytes(input)
  assert.equal(first.path, join(input.root, 'fleet:sender', '2026-09-01', 'event-7', 'proof.txt'))
  const stamp = fs.statSync(first.path)
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('must not rewrite') })
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-03T00:00:01Z') })
  assert.deepEqual(await materializeAttachmentBytes(input), first)
  assert.equal(fs.statSync(first.path).mtimeMs, stamp.mtimeMs)
})

for (const corrupt of ['short', 'same-size']) test(`readback detects ${corrupt} corruption and removes the destination`, async t => {
  const input = setup(t)
  const rename = fs.renameSync
  let destination
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to)
    destination = to
    fs.writeFileSync(to, corrupt === 'short' ? 'x' : Buffer.alloc(input.bytes.length, 120))
  })
  await assert.rejects(materializeAttachmentBytes(input), /readback mismatch after rename/)
  assert.equal(fs.existsSync(destination), false)
})

test('missing event timestamp retains the current-date path during sender rollout', async t => {
  const input = { ...setup(t), eventTimestamp: undefined }
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-03T00:00:01Z') })
  const result = await materializeAttachmentBytes(input)
  assert.equal(result.path, join(input.root, 'fleet:sender', '2026-09-03', 'event-7', 'proof.txt'))
  assert.deepEqual(fs.readFileSync(result.path), input.bytes)
})

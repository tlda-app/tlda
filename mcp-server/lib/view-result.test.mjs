import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pendingViewsFor, startViewPreparation, uploadViewResult } from './view-result.mjs'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const result = revision => ({ content: [
  { type: 'text', text: `Chapter view\nrevision ${revision}\n${'body\n'.repeat(20)}` },
  { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
], provenance: { artifactId: `artifact-${revision}`, identity: { sourceRevision: revision, buildId: `build-${revision}` },
  selection: { heading: 'Example' }, controls: { tabs: ['A', 'B'] }, observedState: { tab: 'B' } } })

test('view output saves the completed message exactly, never the preparation receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'view-output-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const run = output => new Promise(resolve => {
    const receipt = startViewPreparation({ args: { project: 'test', ...(output ? { output } : {}) }, scope: output || 'context',
      start: () => ({ id: 'view-output' }), receipt: () => ({ content: [{ type: 'text', text: 'Preparing' }] }),
      prepare: async () => result('same'), upload: async () => ({ url: 'https://example.test/view.png' }),
      deliver: (_, status, detail) => resolve({ status, detail }),
    })
    assert.equal(receipt.content[0].text, 'Preparing')
  })
  const context = await run()
  const destination = join(dir, 'view.md')
  const saved = await run(destination)
  assert.equal(saved.status, 'completed')
  assert.deepEqual(await readFile(destination), Buffer.from(context.detail.message))
  assert.equal(saved.detail.message, destination)
  assert.deepEqual(saved.detail.attachments, context.detail.attachments)
  assert.equal(saved.detail.resultId, context.detail.resultId)
  const missing = join(dir, 'missing', 'view.md')
  const failure = await run(missing)
  assert.equal(failure.status, 'failed')
  assert.ok(failure.detail.error.includes(missing))
  assert.match(failure.detail.error, /ENOENT/)
  assert.equal(failure.detail.message, undefined)
  assert.equal(failure.detail.attachments, undefined)
})

test('receipt precedes slow metadata and uploads; repeated pending calls share the mailbox', async t => {
  let finishUpload
  const gate = new Promise(resolve => { finishUpload = resolve })
  let delivered
  const completion = new Promise(resolve => { delivered = resolve })
  let preparations = 0
  let uploads = 0
  const before = performance.now()
  const options = {
    args: { project: 'fixture', heading: 'Example' }, scope: 'test',
    start: () => ({ id: 'mailbox-fixture', ownerId: 'reader' }), receipt: mailbox => ({ id: mailbox.id }),
    prepare: async () => { preparations++; return result('old') },
    upload: async bytes => { uploads++; assert.deepEqual(bytes, png); await gate; return { url: 'https://example.test/old.png' } },
    deliver: (mailbox, status, detail) => delivered({ mailbox, status, detail }),
  }
  const receipt = startViewPreparation(options)
  const receiptMs = performance.now() - before
  assert.equal(preparations, 0, 'even metadata resolution is deferred')
  assert.deepEqual(startViewPreparation({ ...options, args: { heading: 'Example', project: 'fixture' } }), receipt)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(preparations, 1)
  assert.equal(uploads, 1)
  assert.deepEqual(pendingViewsFor('reader').map(view => view.id), [receipt.id])
  assert.deepEqual(pendingViewsFor('another-reader'), [])
  finishUpload()
  const completed = await completion
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pendingViewsFor('reader'), [])
  assert.equal(completed.status, 'completed')
  assert.equal(completed.detail.identity.sourceRevision, 'old')
  assert.ok(receiptMs < 50)
  t.diagnostic(`receipt ${receiptMs.toFixed(2)}ms; completion ${(performance.now() - before).toFixed(2)}ms (upload held for 100ms)`)
})

test('chat PNG hash matches agent bytes and old result survives a newer build', async () => {
  const stored = new Map()
  const upload = async (bytes, name) => { const url = `https://example.test/${stored.size}/${name}`; stored.set(url, Buffer.from(bytes)); return { url } }
  const old = await uploadViewResult(result('old'), upload)
  const saved = JSON.stringify(old)
  await uploadViewResult(result('new'), upload)
  assert.equal(JSON.stringify(old), saved)
  const attachment = old.attachments[0]
  assert.equal(attachment.sha256, createHash('sha256').update(png).digest('hex'))
  assert.deepEqual(stored.get(attachment.url), png)
  assert.equal(old.identity.buildId, 'build-old')
  assert.deepEqual(old.observedState, { tab: 'B' })
  assert.ok(old.message.startsWith('![Chapter view]'), 'image is ahead of the text fold')
})

test('capture and upload failures deliver errors, never a partial completion', async () => {
  for (const mode of ['capture', 'upload']) {
    let done
    const completion = new Promise(resolve => { done = resolve })
    startViewPreparation({ args: { mode }, scope: 'error-test',
      start: () => ({ id: mode }), receipt: m => m,
      prepare: async () => mode === 'capture' ? { isError: true, content: [{ type: 'text', text: 'requested slide failed' }] } : result('old'),
      upload: async () => { throw new Error('upload unavailable') },
      deliver: (_, status, detail) => done({ status, detail }),
    })
    const failure = await completion
    assert.equal(failure.status, 'failed')
    assert.match(failure.detail.error, mode === 'capture' ? /requested slide failed/ : /upload unavailable/)
    assert.equal(failure.detail.attachments, undefined)
  }
})

test('warm image uploads reuse exact bytes; changed bytes invalidate even with the same view identity', async () => {
  let urls = {}
  let uploads = 0
  const cached = result('same')
  cached.uploadCache = { read: () => ({ ...urls }), write: value => { urls = value } }
  const upload = async () => ({ url: `https://example.test/${++uploads}.png` })
  const first = await uploadViewResult(cached, upload)
  const warm = await uploadViewResult(cached, upload)
  assert.equal(uploads, 1)
  assert.equal(first.resultId, warm.resultId)
  assert.equal(first.attachments[0].url, warm.attachments[0].url)
  cached.content[1].data = Buffer.concat([png, Buffer.from('changed')]).toString('base64')
  const changed = await uploadViewResult(cached, upload)
  assert.equal(uploads, 2)
  assert.notEqual(changed.resultId, first.resultId)
  assert.notEqual(changed.attachments[0].url, first.attachments[0].url)
})

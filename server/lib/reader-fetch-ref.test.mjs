import test from 'node:test'
import assert from 'node:assert/strict'
import { readerFetchRefRecord } from './reader-fetch-ref.mjs'

const attachment = { id: 0, name: 'dummy.bin', url: '/api/file?path=/u/dummy.bin', sha256: 'a'.repeat(64), mimeType: 'application/octet-stream' }
const now = '2026-11-28T00:00:00.000Z'

test('a daemonless reader gets a reader-fetch ref, addressed or not', () => {
  for (const readerFetchOnly of [false, true]) {
    const record = readerFetchRefRecord({ route: { daemonless: 'cloud-box:cloud' }, readerFetchOnly, attachment, eventId: 7, sourceAgent: 'fleet:s', now })
    assert.equal(record.state, 'skipped')
    assert.equal(record.reader_fetch, true)
    assert.match(record.reason, /^cloud-box:cloud runs no daemon/)
    assert.deepEqual(record.provenance, { eventId: 7, attachmentId: '0', url: attachment.url })
  }
})

// The branch a send cannot reach in a test: an observer that has a daemon by
// the time its ref is processed is shown the upload, and nothing is fetched or
// copied for it.
test('an observer with a daemon is shown the upload: no reader fetch, no daemon copy', () => {
  const record = readerFetchRefRecord({ route: { route: { daemon_key: 'mini:testing' } }, readerFetchOnly: true, attachment, eventId: 7, sourceAgent: 'fleet:s', now })
  assert.equal(record.state, 'skipped')
  assert.equal(record.reader_fetch, undefined)
  assert.match(record.reason, /observer with a daemon is shown the upload/)
})

test('an addressed reader with a daemon gets no record here: it takes the daemon path', () => {
  assert.equal(readerFetchRefRecord({ route: { route: { daemon_key: 'mini:testing' } }, readerFetchOnly: false, attachment, eventId: 7, now }), null)
  assert.equal(readerFetchRefRecord({ route: { error: 'no route' }, readerFetchOnly: false, attachment, eventId: 7, now }), null)
})

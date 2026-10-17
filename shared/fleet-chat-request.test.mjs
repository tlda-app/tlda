import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { authoredChatRequestHash, retainedChatRetryParams } from './fleet-chat-request.mjs'
import { FleetTransportOutbox } from './fleet-transport-outbox.mjs'

test('authored fingerprint ignores newly generated document/preamble/upload context; existing outbox retains the original bytes', t => {
  const db = new Database(':memory:'); t.after(() => db.close())
  const outbox = new FleetTransportOutbox(db)
  const args = { to: 'fleet:peer', message: 'See the result.', request_id: 'same' }
  const hash = authoredChatRequestHash(args, args.message)
  const first = { to: args.to, message: args.message,
    metadata: { client_request_key: 'same', client_request_hash: hash },
    context: { doc: 'test', version: 'v1' }, preambleRef: { doc: 'test', version: 'v1' },
    inline_attachments: [{ url: '/uploads/first', sha256: 'same-file-bytes' }],
  }
  outbox.enqueue({ operationId: 'same', agentId: 'fleet:sender', type: 'chat', params: first })
  const regenerated = { ...first, context: { doc: 'test', version: 'v2' }, preambleRef: { doc: 'test', version: 'v2' },
    inline_attachments: [{ url: '/uploads/new-automatic-url', sha256: 'same-file-bytes' }] }
  const preserved = retainedChatRetryParams(regenerated, outbox.get('same').params)
  assert.deepEqual(preserved, first)
  outbox.markAccepted('same', { ok: true, event_ids: [17] })
  assert.deepEqual(retainedChatRetryParams(regenerated, outbox.get('same').params), first)
  const changed = { ...regenerated, message: 'changed authored content', metadata: { ...first.metadata,
    client_request_hash: authoredChatRequestHash({ ...args, message: 'changed authored content' }, 'changed authored content') } }
  assert.throws(() => retainedChatRetryParams(changed, outbox.get('same').params), /different authored arguments/)
})

test('all authored routing/body fields and changed selected file content discriminate retry conflicts', () => {
  const args = { to: 'fleet:peer', message: 'same', request_id: 'same' }
  const initial = authoredChatRequestHash(args, 'same')
  assert.equal(authoredChatRequestHash({ ...args }, 'same'), initial)
  for (const change of [{ to: 'fleet:other' }, { reply_to: 1 }, { max_recipients: 1 }, { amend_id: 1 }, { outline: true }, { file: 'source.md' }, { selector: '#other' }, { message: 'changed' }]) {
    assert.notEqual(authoredChatRequestHash({ ...args, ...change }, 'same'), initial)
  }
  assert.notEqual(authoredChatRequestHash(args, 'changed selected file text'), initial)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createMintProgressNotice } from './mint-owner-notice.mjs'

function harness(owner) {
  const sent = []
  const notify = createMintProgressNotice({ getAgent: async () => owner, chat: async (...args) => { sent.push(args) } })
  return { notify, sent }
}

test("a person's mint progress stays on the mint card and does not reach their chat", async () => {
  const { notify, sent } = harness({ id: 'fleet:skip', human: true })
  await notify({ ownerId: 'fleet:skip', id: 'mailbox:1' }, 'has not logged in yet', { type: 'spawn_no_answer' })
  assert.deepEqual(sent, [])
})

test("an agent's mint progress is chatted to it", async () => {
  const { notify, sent } = harness({ id: 'fleet:minter', human: false })
  await notify({ ownerId: 'fleet:minter', id: 'mailbox:1' }, 'has not logged in yet', { type: 'spawn_no_answer' })
  assert.deepEqual(sent, [['fleet:tlda', 'fleet:minter', 'has not logged in yet', { type: 'spawn_no_answer' }]])
})

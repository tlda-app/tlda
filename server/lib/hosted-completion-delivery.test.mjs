import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FleetStore } from './fleet-store.mjs'
import { decideSubscriptionDelivery } from '../../shared/inbox-attention.mjs'
import { hostedCompletionOwner, needsLocalAttachmentCopy, ownMailboxCompletionOwner } from './hosted-completion-delivery.mjs'

const owner = 'fleet:hosted-view-owner'
const completion = () => ({ from: owner, to: owner, metadata: {
  type: 'mailbox_complete', mailbox_kind: 'document-view', mailbox_id: 'mailbox:view-1',
  status: 'completed', detail: { origin: 'hosted-document-view', project: 'chapter' },
} })

test('payload metadata cannot confer the internal own-completion context', () => {
  const payload = completion()
  payload._hostedDocumentCompletionOwner = owner
  assert.equal(hostedCompletionOwner(undefined, payload), null)
  assert.equal(hostedCompletionOwner('fleet:someone-else', payload), null)
  assert.equal(hostedCompletionOwner(owner, payload), owner)
  for (const override of [{ from: 'fleet:other' }, { to: 'awake' }, { to: 'fleet:other' }, { metadata: {} }]) {
    assert.equal(hostedCompletionOwner(owner, { ...payload, ...override }), null)
  }
  for (const override of [{ type: 'chat' }, { mailbox_kind: 'other' }, { status: 'pending' },
    { detail: { origin: 'ordinary-chat', project: 'chapter' } }, { mailbox_id: '' }]) {
    assert.equal(hostedCompletionOwner(owner, { ...payload, metadata: { ...payload.metadata, ...override } }), null)
  }
  assert.equal(hostedCompletionOwner(owner, { ...payload, metadata: { ...payload.metadata, status: 'failed' } }), owner)
})

test('trusted completion uses existing immediate/hold/batch policies without changing ordinary self mail', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-completion-store-'))
  const store = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  await store.upsertAgent({ id: owner, friendly_name: 'hosted-view-owner', human: false })
  await store.upsertAgent({ id: 'fleet:other', friendly_name: 'other', human: false })
  const trustedOwner = hostedCompletionOwner(owner, completion())
  const resolve = (recipients = owner, context = trustedOwner) => store.resolveSubscriptionDeliveries(owner, recipients, 'chat', null, { selfCompletionOwner: context })
  assert.deepEqual(resolve(), [], 'no subscription means no invented notification')
  const subscription = store.ensureSubscription({ owner, query: 'to:my_labels', notificationPolicy: 'immediate' })
  for (const policy of ['immediate', 'hold', 'batch(30s)']) {
    store.setSubscriptionPolicy(subscription.subscription_id, policy)
    const matches = resolve()
    assert.equal(matches.length, 1)
    assert.equal(matches[0].direct, true)
    assert.equal(matches[0].notification_policy, policy)
    const decision = decideSubscriptionDelivery({ policy: matches[0].notification_policy, priority: 'normal', now: 1000 })
    assert.equal(decision.delivery, { immediate: 'notified', hold: 'queued', 'batch(30s)': 'batched' }[policy])
    assert.deepEqual(resolve(owner, null), [], 'ordinary self mail remains suppressed')
    assert.deepEqual(resolve(owner, 'fleet:other'), [], 'a different completion owner grants nothing')
    assert.deepEqual(resolve([owner, 'fleet:other']), [], 'a completion cannot notify its sender through group fanout')
  }
  const otherMail = store.resolveSubscriptionDeliveries('fleet:other', owner, 'chat')
  assert.equal(otherMail.length, 1, 'ordinary incoming mail still matches')
})

test('only the configured daemon-less completion owner avoids local attachment copying', () => {
  const base = { completionOwner: owner, recipientId: owner, hostedConfigured: true, daemonRoute: null }
  assert.equal(needsLocalAttachmentCopy(base), false)
  for (const override of [{ completionOwner: null }, { recipientId: 'fleet:other' },
    { hostedConfigured: false }, { daemonRoute: { daemon_key: 'machine:testing' } }]) {
    assert.equal(needsLocalAttachmentCopy({ ...base, ...override }), true)
  }
})

test('local MCP mailbox_complete notifies the sole caller on both completed and failed without granting hosted trust', async t => {
  const localOwner = 'fleet:local-view-caller'
  for (const status of ['completed', 'failed']) {
    const metadata = {
      type: 'mailbox_complete',
      mailbox_kind: 'document-view',
      mailbox_id: 'mailbox:mcp-document-view-1',
      status,
      detail: status === 'failed' ? { error: 'document has no built pages' } : { message: 'ok' },
    }
    assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner], metadata }), localOwner, `local ${status} resolves owner`)
    assert.equal(hostedCompletionOwner(undefined, { from: localOwner, to: localOwner, metadata }), null, `local ${status} does not confer hosted trust`)
    assert.equal(needsLocalAttachmentCopy({ completionOwner: null, recipientId: localOwner, hostedConfigured: true, daemonRoute: null }), true)
  }
  const validMeta = { type: 'mailbox_complete', mailbox_kind: 'document-view', mailbox_id: 'mailbox:1', status: 'failed' }
  assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner, 'fleet:other'], metadata: validMeta }), null, 'group fanout never self-notifies')
  assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: ['fleet:other'], metadata: validMeta }), null)
  assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner], metadata: { ...validMeta, type: 'chat' } }), null)
  assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner], metadata: { ...validMeta, status: 'pending' } }), null)
  assert.equal(ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner], metadata: { ...validMeta, mailbox_id: '' } }), null)

  const root = mkdtempSync(join(tmpdir(), 'tlda-local-mailbox-store-'))
  const store = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  await store.upsertAgent({ id: localOwner, friendly_name: 'local-view-caller', human: false })
  store.ensureSubscription({ owner: localOwner, query: 'to:my_labels', notificationPolicy: 'immediate' })
  const selfCompletionOwner = ownMailboxCompletionOwner({ from: localOwner, recipients: [localOwner], metadata: validMeta })
  const matches = store.resolveSubscriptionDeliveries(localOwner, localOwner, 'chat', null, { selfCompletionOwner })
  assert.equal(matches.length, 1, 'failed local view mailbox matches owner immediate subscription')
  assert.equal(decideSubscriptionDelivery({ policy: matches[0].notification_policy, priority: 'normal', now: 1000 }).delivery, 'notified')
})

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import { JSDOM } from 'jsdom'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { installReviewedActionRoutes } from '../routes/reviewed-actions.mjs'
import { initAuth } from './auth.mjs'
import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import { renderChatLine } from '../../src/fleet/chat-render.mjs'
import { clickReviewedDecision } from '../../src/fleet/reviewed-action-card.mjs'

const writer = 'fleet:review-writer', owner = 'fleet:review-owner'
const manifest = {
  version: 1, kind: 'guidance', source: { digest: '1'.repeat(64) },
  destination: { machine: 'fixture', targets: ['base/codex'] },
  prior: { digest: '2'.repeat(64) }, changes: [{ path: 'base/codex/AGENTS.md', before: 'old', after: 'new' }],
}

test('operator card, persisted typed claim and ordinary concurrent event updates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'typed-fleet-'))
  const path = join(root, 'fleet.db')
  const a = new FleetStoreClient(path, { taskDoc: false })
  await a.upsertAgent({ id: owner, friendly_name: 'operator', human: true })
  await a.upsertAgent({ id: writer, friendly_name: 'writer', human: false })
  const b = new FleetStoreClient(path, { taskDoc: false })
  await b.getAgent(owner)
  t.after(async () => { await a.close(); await b.close(); await rm(root, { recursive: true, force: true }) })
  const app = express()
  app.use(express.json())
  initAuth({ tokenGating: false })
  const projected = []
  installReviewedActionRoutes(app, { getStore: () => a, ownerId: owner, projectUpdate: event => projected.push(event) })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port
  const post = (path, body) => fetch(url + '/api/fleet/reviewed-actions' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const create = async () => (await post('', { manifest, writer })).json()
  const { id, digest } = await create()
  const saved = await a.getEventById(id)
  const render = event => new JSDOM(renderChatLine(convertChatEvent(event), {
    agentLabel: () => 'writer', getNickClass: () => '', getAgents: () => [], getTasks: () => [], isHumanId: () => true, viewerIsHuman: true,
  })).window.document
  const dom = render(saved)
  assert.deepEqual([...dom.querySelectorAll('button')].map(b => b.textContent), ['Allow once', 'Decline'])
  assert.match(dom.querySelector('details').textContent, /AGENTS.md/)
  assert.equal(dom.querySelector('.lc-approve-btn'), null)
  const stale = saved.metadata
  const ordinaryWrites = () => Promise.all([
    b.updateEventMetadata(id, { reviewedAction: null, delivery: 'updated' }),
    b.replaceEventMetadata(id, { ...stale, delivery: 'replaced' }),
    b.replaceEventTextAndMetadata(id, 'stale delivery amendment', { ...stale, delivery: 'amended' }),
    b.amendEventText(id, 'earlier title'),
    b.respondToLegacyPrompt(id, 'approved').then(result => assert.equal(result, null)),
  ])
  await Promise.all([ordinaryWrites(), clickReviewedDecision(dom.querySelector('button'), (path, init) => fetch(url + path, init))])
  assert.match(dom.querySelector('[role=status]').textContent, /Allowed once/)
  assert.equal(projected.at(-1).metadata.reviewedAction.decision.role, 'operator')
  const duplicate = await post('/' + id + '/decide', { decision: 'decline', kind: 'guidance', digest })
  assert.deepEqual(await duplicate.json(), { changed: false, state: 'allowed' })
  const claim = store => store.claimReviewedAction(id, 'guidance', digest, digest, writer)
  const [one, two] = await Promise.all([claim(a), claim(b), ordinaryWrites()])
  const winner = [one, two].find(result => result.claimId)
  assert.ok(winner)
  assert.deepEqual([one.changed, two.changed].sort(), [false, true])
  const get = () => a.getEventById(id)
  assert.equal((await get()).text, 'Agent wants to apply guidance')
  assert.equal((await get()).metadata.reviewedAction.state, 'running')
  await b.updateRecipientAttachment(id, owner, 'fixture-file', { state: 'available' })
  const receipt = (await get()).metadata
  assert.ok(receipt.recipient_refs[owner])
  assert.deepEqual(receipt.reviewedAction.manifest, manifest)
  assert.equal(receipt.reviewedAction.claim.id, winner.claimId)
  assert.equal(receipt.approvedAt, undefined)

  const finish = (claimId, state) => a.finishReviewedAction(id, 'guidance', digest, claimId, { state, stage: 'readback', effects: ['one file observed'] })
  await assert.rejects(finish('different', 'applied'), /Different writer claim/)
  await Promise.all([finish(winner.claimId, 'partial'), ordinaryWrites()])
  assert.equal((await get()).metadata.reviewedAction.state, 'partial')
  assert.equal((await claim(b)).claimId, undefined)
  const next = await create()
  await a.decideReviewedAction(next.id, 'guidance', next.digest, 'allow', 'operator')
  await assert.rejects(a.claimReviewedAction(next.id, 'guidance', next.digest, next.digest, writer), /Reconcile/)
  assert.equal((await a.claimReviewedAction(next.id, 'guidance', next.digest, '9'.repeat(64), writer)).state, 'stale')
  const restarted = new FleetStoreClient(path, { taskDoc: false })
  try {
    const rendered = render(await restarted.getEventById(id))
    assert.match(rendered.body.textContent, /Partial result · approval consumed/)
    assert.equal(rendered.querySelector('button'), null)
  } finally { await restarted.close() }
  const denied = await create()
  await a.decideReviewedAction(denied.id, 'guidance', digest, 'decline', 'operator')
  assert.deepEqual(await a.claimReviewedAction(denied.id, 'guidance', digest, digest, writer), { changed: false, state: 'declined' })
  const old = await a.share({ type: 'terminal_attention', from: writer, to: owner, text: 'Original notice', metadata: { reason: 'permission' } })
  assert.ok((await a.respondToLegacyPrompt(old.id, 'rejected')).rejectedAt)
})

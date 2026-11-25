// Pipe JSON decisions to the actual card handler against a loopback-only
// route and a fresh store. This fixture is never imported by the server.
import assert from 'node:assert/strict'
import express from 'express'
import { JSDOM } from 'jsdom'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { FleetStoreClient } from '../../server/lib/fleet-store-client.mjs'
import { installReviewedActionRoutes } from '../../server/routes/reviewed-actions.mjs'
import { initAuth } from '../../server/lib/auth.mjs'
import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import { renderChatLine } from '../../src/fleet/chat-render.mjs'
import { handleReviewedCardClick } from '../../src/fleet/reviewed-action-card.mjs'

const openStore = () => new FleetStoreClient(join(process.env.TLDA_CONFIG_DIR, 'fixture.db'), { taskDoc: false })
let store = openStore()
const ownerId = 'fleet:fixture-operator'
await store.upsertAgent({ id: ownerId, friendly_name: 'fixture-operator', human: true })
await store.upsertAgent({ id: 'fleet:fixture-writer', friendly_name: 'fixture-writer', human: false })
initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
const app = express()
app.use(express.json({ limit: '50mb' }))
const emit = (data) => console.log('REVIEW ' + JSON.stringify(data))
function observeRequests() {
  store.onEvent((event) => {
    if (event.metadata?.reviewedAction) emit({ requested: event })
  })
}
observeRequests()
let loseFinish = false
let dropReplyFor
let race

// A normal command creates a new event per invocation. Model duplicate
// delivery of ONE pending receipt, only to two identical requests. Both
// processes still prepare their own output and use the real operator, route,
// destination lock, preflight, SQLite claim, and file/Git writer.
async function armRace() {
  const ordinary = openStore()
  await ordinary.getAgent(ownerId)
  const create = store.createReviewedAction
  race = { ordinary, allowedReplies: [] }
  store.createReviewedAction = async (...args) => {
    if (!race.first) {
      race.args = args
      race.first = create(...args)
      return race.first
    }
    store.createReviewedAction = create
    assert.deepEqual(args, race.args, 'The writers must request the same bytes and destination')
    race.event = await race.first
    emit({ duplicateReceipt: race.event.id })
    return race.event
  }
}

app.use((req, res, next) => {
  if (loseFinish && req.path.endsWith('/finish')) {
    loseFinish = false
    return res.status(503).json({ error: 'Synthetic lost finish receipt' })
  }
  if (dropReplyFor && req.path.endsWith('/' + dropReplyFor)) {
    dropReplyFor = undefined
    // The real route has committed its transition before sending this reply.
    res.json = (body) => {
      assert.ok(body.changed)
      res.destroy()
    }
  }
  if (race?.event) {
    const id = race.event.id
    if (req.method === 'GET' && req.path.endsWith('/' + id) && race.allowedReplies) {
      const send = res.json.bind(res)
      res.json = (body) => {
        if (body.state !== 'allowed') return send(body)
        race.allowedReplies.push(() => send(body))
        if (race.allowedReplies.length === 2) {
          for (const reply of race.allowedReplies) reply()
          race.allowedReplies = null
        }
      }
    }
    if (req.path.endsWith('/' + id + '/claim') && !race.update) {
      // This second database worker holds the original pending metadata.
      // Its ordinary amendment races the writer's allowed -> running claim.
      race.update = race.ordinary.replaceEventTextAndMetadata(id, 'delivery update', {
        ...race.event.metadata,
        deliveryNote: 'fixture delivered',
      })
    }
  }
  next()
})
installReviewedActionRoutes(app, {
  getStore: () => store,
  ownerId,
  projectUpdate: (event) => emit({ updated: event.metadata.reviewedAction }),
})
const server = app.listen(0, '127.0.0.1', () => emit({ port: server.address().port }))
for await (const line of createInterface({ input: process.stdin })) {
  const { eventId, decision, fault } = JSON.parse(line)
  if (fault === 'duplicateReceipt') {
    await armRace()
    emit({ ready: true })
    continue
  }
  if (fault === 'loseClaimReply' || fault === 'loseFinishReply') {
    dropReplyFor = fault === 'loseClaimReply' ? 'claim' : 'finish'
    emit({ ready: true })
    continue
  }
  if (fault === 'reopen') {
    if (race) {
      assert.ok(race.update && !race.allowedReplies)
      await race.update
      await race.ordinary.close()
      race = null
    }
    await store.close()
    store = openStore()
    observeRequests()
  }
  if (fault === 'loseFinish') {
    loseFinish = true
    emit({ ready: true })
    continue
  }
  const event = await store.getEventById(eventId)
  const dom = new JSDOM(
    renderChatLine(convertChatEvent(event), {
      agentLabel: () => 'writer',
      getNickClass: () => '',
      getAgents: () => [],
      getTasks: () => [],
      isHumanId: () => true,
      viewerIsHuman: true,
    })
  )
  if (fault === 'reopen') {
    const document = dom.window.document
    emit({
      reopened: event,
      controls: document.querySelectorAll('[data-review-decision]').length,
      status: document.querySelector('[role=status]').textContent,
    })
    dom.window.close()
    continue
  }
  const button = dom.window.document.querySelector('[data-review-decision="' + decision + '"]')
  const request = (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        ...init.headers,
        authorization: 'Bearer ' + process.env.TLDA_TOKEN_READ,
      },
    })
  let dispatched
  dom.window.document.body.addEventListener('click', (e) => {
    dispatched = handleReviewedCardClick(
      e,
      [convertChatEvent(event)],
      'http://127.0.0.1:' + server.address().port,
      request
    )
  })
  dom.window.document.querySelector('summary').click()
  button.click()
  await dispatched
  dom.window.close()
}
if (race) await race.ordinary.close()
await store.close()
server.close()

// Pipe JSON decisions to the actual card handler against a loopback-only
// route and a fresh store. This fixture is never imported by the server.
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

const store = new FleetStoreClient(join(process.env.TLDA_CONFIG_DIR, 'fixture.db'), { taskDoc: false })
const ownerId = 'fleet:fixture-operator'
await store.upsertAgent({ id: ownerId, friendly_name: 'fixture-operator', human: true })
await store.upsertAgent({ id: 'fleet:fixture-writer', friendly_name: 'fixture-writer', human: false })
initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
const app = express()
app.use(express.json({ limit: '50mb' }))
let loseFinish = false
app.use((req, res, next) => {
  if (loseFinish && req.path.endsWith('/finish')) {
    loseFinish = false
    return res.status(503).json({ error: 'Synthetic lost finish receipt' })
  }
  next()
})
const emit = (data) => console.log('REVIEW ' + JSON.stringify(data))
store.onEvent((event) => {
  if (event.metadata?.reviewedAction) emit({ requested: event })
})
installReviewedActionRoutes(app, {
  getStore: () => store,
  ownerId,
  projectUpdate: (event) => emit({ updated: event.metadata.reviewedAction }),
})
const server = app.listen(0, '127.0.0.1', () => emit({ port: server.address().port }))
for await (const line of createInterface({ input: process.stdin })) {
  const { eventId, decision, fault } = JSON.parse(line)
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
  const button = dom.window.document.querySelector('[data-review-decision="' + decision + '"]')
  const request = (url, init) =>
    fetch(url, {
      ...init,
      headers: { ...init.headers, authorization: 'Bearer ' + process.env.TLDA_TOKEN_READ },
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
await store.close()
server.close()

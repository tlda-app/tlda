import { requireOperatorWrite, requireRead } from '../lib/auth.mjs'

// Both writer hooks share the existing operator machinery admission. A click
// records the operator role that admission resolved. It never names a person.
export function installReviewedActionRoutes(app, { getStore, ownerId, projectUpdate }) {
  const root = '/api/fleet/reviewed-actions'
  const route = (verb, path, handler) =>
    app[verb](root + path, requireOperatorWrite, async (req, res) => {
      const store = getStore()
      if (!store) return res.status(503).json({ error: 'Fleet not initialized' })
      try {
        res.json(await handler(store, req))
      } catch (error) {
        res.status(409).json({ error: error.message })
      }
    })
  route('post', '', async (store, { body }) => {
    const agent = await store.findAgent(body.writer)
    if (!agent || !ownerId) throw new Error('Missing writer or operator destination')
    const event = await store.createReviewedAction(agent.id, ownerId, body.manifest)
    return { id: event.id, digest: event.metadata.reviewedAction.digest, state: 'pending' }
  })
  route('get', '/:id', async (store, req) => {
    const event = await store.getEventById(Number(req.params.id))
    const review = event?.metadata?.reviewedAction
    if (!review) throw new Error('No reviewed action')
    if (req.query.inspect === '1') return { id: event.id, review }
    return { id: event.id, digest: review.digest, state: review.state }
  })
  for (const operation of ['decide', 'claim', 'finish', 'push-head', 'reconcile']) {
    route('post', '/:id/' + operation, async (store, req) => {
      const id = Number(req.params.id)
      const { kind, digest, decision, writer, observedDigest, claimId, result } = req.body
      let change
      if (operation === 'decide')
        change = await store.decideReviewedAction(id, kind, digest, decision, req.identity.kind)
      else if (operation === 'claim') {
        const agent = await store.findAgent(writer)
        if (!agent) throw new Error('Missing writer')
        change = await store.claimReviewedAction(id, kind, digest, observedDigest, agent.id, req.body.differences)
      } else if (operation === 'push-head') {
        if (kind !== 'course') throw new Error('Expected a course review')
        change = await store.recordReviewedPushHead(id, digest, claimId, req.body.head, req.body.tree, req.body.parent)
      } else if (operation === 'finish') {
        change = await store.finishReviewedAction(id, kind, digest, claimId, result)
      } else {
        const agent = await store.findAgent(writer)
        if (!agent) throw new Error('Missing writer')
        change = await store.reconcileReviewedAction(
          id,
          kind,
          digest,
          req.body.expected,
          claimId,
          agent.id,
          req.body.observation
        )
      }
      const event = await store.getEventById(id)
      if (change.changed) await projectUpdate(event)
      return { ...change, state: event.metadata.reviewedAction.state }
    })
  }
}

export async function recordLegacyResponse(store, eventId, response, broadcast) {
  const patch = await store.respondToLegacyPrompt(eventId, response)
  if (patch) broadcast('event-update', { id: eventId, metadata_patch: patch })
  return Boolean(patch)
}

export function installLegacyPromptResponseRoute(app, getStore, broadcast) {
  app.post('/api/prompt-respond', requireRead, async (req, res) => {
    const { eventId, response } = req.body || {}
    if (!eventId) return res.status(400).json({ error: 'Missing eventId' })
    const store = getStore()
    if (!store) return res.status(503).json({ error: 'Fleet not initialized' })
    try {
      if (!(await recordLegacyResponse(store, eventId, response, broadcast)))
        return res.status(409).json({ error: 'Use the reviewed action decision' })
      res.json({ ok: true })
    } catch (error) {
      res.status(500).json({ error: error.message })
    }
  })
}

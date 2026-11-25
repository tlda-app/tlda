import { requireOperatorWrite } from '../lib/auth.mjs'

// Both writer hooks share the existing operator machinery admission. A click
// records the operator role that admission resolved. It never names a person.
export function installReviewedActionRoutes(app, { getStore, ownerId, projectUpdate }) {
  const root = '/api/fleet/reviewed-actions'
  const route = (verb, path, handler) => app[verb](root + path, requireOperatorWrite, async (req, res) => {
    const store = getStore()
    if (!store) return res.status(503).json({ error: 'Fleet not initialized' })
    try { res.json(await handler(store, req)) }
    catch (error) { res.status(409).json({ error: error.message }) }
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
    return { id: event.id, digest: review.digest, state: review.state }
  })
  for (const operation of ['decide', 'claim', 'finish']) {
    route('post', '/:id/' + operation, async (store, req) => {
      const id = Number(req.params.id)
      const { kind, digest, decision, writer, observedDigest, claimId, result } = req.body
      let change
      if (operation === 'decide') change = await store.decideReviewedAction(id, kind, digest, decision, req.identity.kind)
      else if (operation === 'claim') {
        const agent = await store.findAgent(writer)
        if (!agent) throw new Error('Missing writer')
        change = await store.claimReviewedAction(id, kind, digest, observedDigest, agent.id)
      } else change = await store.finishReviewedAction(id, kind, digest, claimId, result)
      const event = await store.getEventById(id)
      if (change.changed) await projectUpdate(event)
      return { ...change, state: event.metadata.reviewedAction.state }
    })
  }
}

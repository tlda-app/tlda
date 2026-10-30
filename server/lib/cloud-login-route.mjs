// A joined cloud session's route is the account it joined under, not whatever
// machine the client last set. Normal login rewrites the route that way before
// recording it, so anything that later compares a request's route against the
// recorded one has to apply the same rewrite first.
//
// The durable-login replay did not. After an ACK-loss reconnect it compared a
// raw old-machine route against the stored account route, refused an identical
// replayed login, and left that socket unbound (pic-route-reviewer, 9994070).
// One function, used by both, so the two cannot drift apart again.

// Rewrite only. It establishes no association, writes nothing, and returns the
// route unchanged for an agent that is not a joined cloud session.
//
// A joined cloud session reaching for a route on a machine that is not a
// configured cloud machine still throws, because that is a local route and the
// session cannot be there. That refusal belongs to the rewrite: a caller that
// skipped it would compare a local route against the account route and reject
// it with a message about a mismatch rather than about the local route.
export function cloudLoginRouteForAgent(routeProof, agent, cloudMachines = {}) {
  const account = agent?.metadata?.cloud_machine
  if (!routeProof?.daemon_key) return routeProof
  if (!agent?.metadata?.cloud_session_id || !Object.hasOwn(cloudMachines, account)) return routeProof
  if (!Object.hasOwn(cloudMachines, routeProof.daemon_key.split(':')[0])) {
    const error = new Error('A joined cloud session cannot log in through a local machine route')
    error.status = 400
    throw error
  }
  return { ...routeProof, daemon_key: `${account}:${routeProof.daemon_key.split(':')[1]}` }
}

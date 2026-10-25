// A retired identity does not get a process. Skip's rule is that agents he has
// killed stay dead; the server marks them retired and the daemon refuses to give
// them a process. Every path that starts a process asks here: `rpcWake`, and
// `rpcRestart` before it kills anything, since a restart is a kill and a wake
// and its wake goes straight to `wakeMint`.
//
// Named with the verb that resolves it, because the caller cannot see the mint
// row: a refusal that said only "retired" would send the reader looking for a
// flag they have no way to read.

export function retiredRefusalMessage(facts, identifier) {
  return `${facts?.friendlyName || identifier} is retired: the server marked this identity dead, so it does not get a process. `
    + 'Reanimate it first (lifecycle action "reanimate"), which clears the retirement and lets a wake through.'
}

/** The refusal for a retired row, or null when the row may have a process. */
export function retiredRefusal(facts, identifier) {
  return facts?.processState?.retired ? new Error(retiredRefusalMessage(facts, identifier)) : null
}

/**
 * What `rpcRestart` checks before it kills a session: the identity must be
 * named, and must not be retired. Throws the refusal; returns the resolved row.
 */
export function restartPreflight({ store, params = {} }) {
  const agentId = params.agent_id || params.agentId
  const mintId = params.mint_id || params.mintId
  if (!agentId && !mintId) throw new Error('restart requires agent_id or mint_id')
  const identifier = mintId || agentId
  const facts = store.resolve(identifier)
  const refusal = retiredRefusal(facts, identifier)
  if (refusal) throw refusal
  return { agentId, mintId, facts }
}

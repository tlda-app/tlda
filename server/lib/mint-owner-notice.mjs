// A mint's outcome goes to whoever minted. An agent hears it in chat. A person
// who minted from the app is shown it on the mint's own card, which polls the
// spawn mailbox until it settles (FleetAgentsShape), so a chat copy put it in
// their inbox instead -- Skip got "ordinary-sampling has not answered yet" in
// his chat at 04:05 on 2026-11-11, for a mint whose owner was fleet:skip.
export function createMintOwnerNotice({ getAgent, chat }) {
  return async function chatMintOwner(entry, text, metadata) {
    const owner = await getAgent(entry.ownerId)
    if (owner?.human) return null
    return chat('fleet:tlda', entry.ownerId, text, metadata)
  }
}

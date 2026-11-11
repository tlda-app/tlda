// A mint still starting reports its progress to whoever minted. An agent hears
// it in chat. A person who minted from the app watches it on the mint's card,
// which polls the spawn mailbox while the page is open, so a chat copy only put
// progress in their inbox -- Skip got "ordinary-sampling has not answered yet"
// at 04:05 on 2026-11-11, for a mint whose owner was fleet:skip.
//
// Progress only. The card is transient page state, so an outcome -- a launch
// that failed -- still goes to chat for everyone: a reload or another device
// would otherwise leave no record of it.
export function createMintProgressNotice({ getAgent, chat }) {
  return async function chatMintProgress(entry, text, metadata) {
    const owner = await getAgent(entry.ownerId)
    if (owner?.human) return null
    return chat('fleet:tlda', entry.ownerId, text, metadata)
  }
}

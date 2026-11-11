import { createIdentitySocketPresence } from './identity-socket-presence.mjs'

// A person is here while at least one of their browser connections is open.
export function createHumanPresenceTracker({ onEdge = () => {} } = {}) {
  return createIdentitySocketPresence({
    socketKey: '_tldaHumanId',
    onPresent: (humanId, atMs) => onEdge({ humanId, status: 'here', atMs }),
    onAbsent: (humanId, atMs) => onEdge({ humanId, status: 'away', atMs }),
  })
}

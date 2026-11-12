// The canvas sync socket, observed at the socket.
//
// useSync builds its own ClientWebSocketAdapter when given `uri`, and the
// native WebSocket inside it is not reachable from outside. A status effect in
// React only sees the connection status a render happened to observe, and can
// miss a close/open pair between renders. So the canvas passes `connect`
// instead, and this builds the same adapter tldraw would: same class, same
// reconnect manager, and the same URL — the room uri with useSync's reserved
// `sessionId` (TAB_ID) and `storeId` query params set exactly as
// @tldraw/sync 5.2.0's useSync sets them for `uri`.
//
// The only difference is observation: `_setNewSocket`, which tldraw's
// ReconnectManager calls for every new native socket, also attaches
// addEventListener('open'/'close') listeners. tldraw's own onopen/onclose/
// onerror/onmessage handlers, set by the superclass, are untouched, and nothing
// here closes, opens or delays a socket.

import { ClientWebSocketAdapter } from '@tldraw/sync-core'
import { createSocketTransitionTracker } from './socketTransitions.mjs'

/**
 * The URL useSync 5.2.0 would build for `uri`. Kept identical, including the
 * reserved-parameter errors, so routing cannot drift.
 */
export async function canvasSyncUrl(uri, { sessionId, storeId }) {
  const uriString = typeof uri === 'string' ? uri : await uri()
  const withParams = new URL(uriString)
  if (withParams.searchParams.has('sessionId')) {
    throw new Error('useSync. "sessionId" is a reserved query param name. Please use a different name')
  }
  if (withParams.searchParams.has('storeId')) {
    throw new Error('useSync. "storeId" is a reserved query param name. Please use a different name')
  }
  withParams.searchParams.set('sessionId', sessionId)
  withParams.searchParams.set('storeId', storeId)
  return withParams.toString()
}

export class ObservedClientWebSocketAdapter extends ClientWebSocketAdapter {
  constructor(getUri, tracker) {
    super(getUri)
    this._transitions = tracker
    this._closingByOwner = false
  }

  _setNewSocket(ws) {
    super._setNewSocket(ws)
    // The superclass clears _ws in its own close handler, before our listener
    // runs. Track the last assigned socket independently so an obsolete
    // socket's delayed event cannot start an outage on its replacement.
    this._observedSocket = ws
    const tracker = this._transitions
    ws.addEventListener('open', () => {
      if (this._observedSocket === ws) tracker.opened()
    })
    ws.addEventListener('close', event => {
      if (this._observedSocket !== ws) return
      tracker.closed({
      code: event?.code,
      reason: event?.reason,
      wasClean: event?.wasClean,
      // The adapter being disposed (document unmount) is this tab's choice.
      intentional: this._closingByOwner || this.isDisposed,
      cause: this._closingByOwner || this.isDisposed ? 'adapter-closed' : null,
      })
    })
  }

  sendMessage(msg) {
    // ClientWebSocketAdapter checks connectionStatus === 'online', which stays
    // true after the native WebSocket enters CLOSING or CLOSED until its delayed
    // close event fires _handleDisconnect. Guard readyState so a 5s ping or
    // outgoing push in that window never calls _ws.send() on a closing socket.
    if (this._ws && this._ws.readyState !== (globalThis.WebSocket?.OPEN ?? 1)) return
    return super.sendMessage(msg)
  }

  close() {
    this._closingByOwner = true
    return super.close()
  }
}

/**
 * A `connect` for useSync that is `uri` plus observation.
 * @param {string | (() => string | Promise<string>)} uri
 * @param {object} [options]
 * @param {string} [options.room]
 * @param {(kind: string, options: object) => object} [options.createTracker]
 * @returns {(query: {sessionId: string, storeId: string}) => import('@tldraw/sync-core').ClientWebSocketAdapter}
 */
export function observedSyncConnect(uri, { room = null, createTracker = createSocketTransitionTracker } = {}) {
  return ({ sessionId, storeId }) => new ObservedClientWebSocketAdapter(
    () => canvasSyncUrl(uri, { sessionId, storeId }),
    createTracker('canvas', { fields: { room } }),
  )
}

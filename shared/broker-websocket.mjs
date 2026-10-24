// The WebSocket a broker client (the MCP's notifications, the daemon's link)
// opens to a tlda server's /nats. Same rule as the fleet socket
// (shared/resilient-ws.mjs): a local server on wss:// carries the dev
// certificate, which is not verified; any other server is. Without it a client
// of a local server fails its TLS handshake and is never notified, while the
// fleet socket beside it connects.
import http from 'node:http'
import https from 'node:https'
import WebSocket from 'ws'

export function isLocalWss(url) {
  return url.startsWith('wss://127.0.0.1') || url.startsWith('wss://localhost')
}

/** nats.js `wsFactory`. */
export async function brokerWebSocketFactory(url) {
  const encrypted = url.startsWith('wss://')
  // As for the fleet socket: the global agent, so NODE_USE_ENV_PROXY applies.
  const agent = encrypted ? https.globalAgent : http.globalAgent
  const socket = new WebSocket(url, { agent, ...(isLocalWss(url) ? { rejectUnauthorized: false } : {}) })
  return { socket, encrypted }
}

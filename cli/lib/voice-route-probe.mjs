import { WebSocket } from 'ws'

// The instance id a voice bridge reports in its `hello`, the first message it
// sends on every connection. Anything that is not a bridge -- the app's HTML
// fallback, a 502, another service that happens to upgrade -- fails here with
// what it actually answered.
export function voiceBridgeInstance(url, { timeoutMs = 8000 } = {}) {
  return new Promise((resolveInstance, rejectInstance) => {
    let socket = null
    let settled = false
    const settle = (error, instance) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket?.terminate?.() } catch { /* already closed */ }
      if (error) rejectInstance(error)
      else resolveInstance(instance)
    }
    const timer = setTimeout(() => settle(new Error(`${url} upgraded but sent no voice bridge hello within ${timeoutMs / 1000} s: either it is not the Deepgram bridge, or the bridge there predates the hello and must be redeployed first`)), timeoutMs)
    try {
      socket = new WebSocket(url, { rejectUnauthorized: false })
    } catch (error) {
      settle(new Error(`${url} could not be opened (${error.message})`))
      return
    }
    socket.on('message', data => {
      let message
      try { message = JSON.parse(String(data)) } catch { return }
      if (message?.type !== 'hello') return
      if (typeof message.instance === 'string' && message.instance) settle(null, message.instance)
      else settle(new Error(`${url} sent a hello without a bridge instance`))
    })
    socket.on('unexpected-response', (_request, response) => {
      settle(new Error(`${url} does not reach the voice bridge: an upgrade got HTTP ${response.statusCode} (${response.headers?.['content-type'] || 'no content type'})`))
    })
    socket.on('error', error => settle(new Error(`${url} could not be reached (${error.message})`)))
  })
}

// Whether the browser's direct URL reaches THIS role's bridge: the instance that
// answers there must be the instance that answers on the bridge URL the server
// itself uses (loopback on the role). A wss://<any host>/voice that reaches some
// other machine's bridge, or the app, is refused with what it reached.
export async function voiceRouteReachesBridge(directUrl, bridgeUrl, probe = voiceBridgeInstance) {
  const local = await probe(bridgeUrl)
  const direct = await probe(directUrl)
  if (direct !== local) {
    throw new Error(`${directUrl} reaches a voice bridge, but not this role's: it answered as instance ${direct}, while ${bridgeUrl} answers as ${local}`)
  }
  return direct
}

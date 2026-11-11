import { WebSocket } from 'ws'

// The instance id a voice bridge reports in its `hello`, the first message it
// sends on every connection. Anything that is not a bridge -- the app's HTML
// fallback, a 502, another service that happens to upgrade -- fails here with
// what it actually answered.
//
// TLS is verified the way his browser verifies it, so a URL that passes here is one
// the browser can use. The single exception is `loopbackBridge`: the server's own
// route to the bridge on this machine (deepgramBridgeUrl, ws://127.0.0.1:8180 on
// testing). If that is wss on a loopback host its certificate is a local one the
// browser never sees, so it is not verified; on any other host it is.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME|ALTNAME|TLS/i

export function voiceBridgeInstance(url, { timeoutMs = 8000, loopbackBridge = false } = {}) {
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
      const relaxed = loopbackBridge && LOOPBACK_HOSTS.has(new URL(url).hostname)
      // Verification is set on the connection itself: agent shells, where `tlda config
      // apply` runs, export NODE_TLS_REJECT_UNAUTHORIZED=0, and the process default
      // would then accept a certificate his browser refuses.
      socket = new WebSocket(url, { rejectUnauthorized: !relaxed })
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
    socket.on('error', error => {
      if (CERTIFICATE_ERROR.test(String(error.code || '')) || CERTIFICATE_ERROR.test(String(error.message || ''))) {
        settle(new Error(`${url} presents a TLS certificate that does not verify (${error.code || error.message}): a browser would refuse this route`))
      } else {
        settle(new Error(`${url} could not be reached (${error.message})`))
      }
    })
  })
}

// Whether the browser's direct URL reaches THIS role's bridge: the instance that
// answers there must be the instance that answers on the bridge URL the server
// itself uses (loopback on the role). A wss://<any host>/voice that reaches some
// other machine's bridge, or the app, is refused with what it reached.
export async function voiceRouteReachesBridge(directUrl, bridgeUrl, probe = voiceBridgeInstance) {
  const local = await probe(bridgeUrl, { loopbackBridge: true })
  const direct = await probe(directUrl)
  if (direct !== local) {
    throw new Error(`${directUrl} reaches a voice bridge, but not this role's: it answered as instance ${direct}, while ${bridgeUrl} answers as ${local}`)
  }
  return direct
}

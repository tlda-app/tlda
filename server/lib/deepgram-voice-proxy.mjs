import { WebSocket } from 'ws'

// /voice/deepgram-sdk — same-origin relay to the SDK Deepgram bridge.
// A device that can't reach the bridge directly connects here over the TLS the
// page is already authenticated on; we preserve binary PCM + text control
// framing both ways.
//
// The real upstream socket is the only connection made. It used to be preceded
// by a throwaway probe socket to the same address, opened, waited on and closed
// before the real one was dialed: an extra handshake on every reconnect, and a
// spurious "browser connected / browser disconnected" pair in the bridge log
// each time. Whether the bridge is reachable is answered by the real socket
// itself — it opens, or it errors before opening and the client is told the
// bridge is unavailable, exactly as the probe's failure used to tell it.
export function proxyDeepgramVoice(browserWs, { bridgeUrl, maxPendingBytes }) {
  let upstream = null
  let closed = false
  const pending = []
  let pendingBytes = 0
  let droppedFrames = 0
  let flushedFrames = 0

  const proxySnapshot = () => ({
    pendingFrames: pending.length,
    pendingBytes,
    oldestAgeMs: pending.length ? Math.max(0, Date.now() - pending[0].queuedAt) : null,
    droppedFrames,
    flushedFrames,
    maxPendingBytes,
    upstreamReadyState: upstream?.readyState ?? null,
  })

  const sendProxyStatus = () => {
    if (browserWs.readyState !== 1) return
    try {
      browserWs.send(JSON.stringify({ type: 'proxy_status', proxy: proxySnapshot(), timestamp: Date.now() }))
    } catch (err) {
      // Best-effort telemetry must not interrupt live audio proxying.
      console.warn('[voice-proxy:sdk] proxy telemetry send failed:', err.message)
    }
  }

  const dropPendingAt = (index) => {
    const [frame] = pending.splice(index, 1)
    if (!frame) return
    pendingBytes = Math.max(0, pendingBytes - frame.data.length)
    droppedFrames++
  }

  const prunePending = () => {
    while (pendingBytes > maxPendingBytes && pending.length) dropPendingAt(0)
  }

  const closeBoth = () => {
    if (closed) return
    closed = true
    try { browserWs.close() } catch { /* already closing; the close is the goal */ }
    try { upstream?.close() } catch { /* already closing; the close is the goal */ }
  }

  const reportBridgeUnavailable = () => {
    if (browserWs.readyState !== 1) return
    try {
      browserWs.send(JSON.stringify({ type: 'status', status: 'error', error: 'bridge unavailable' }))
    } catch (err) {
      // Every caller closes both sockets next; the browser sees the close either way.
      console.warn('[voice-proxy:sdk] bridge-unavailable status send failed:', err.message)
    }
  }

  browserWs.on('message', (data, isBinary) => {
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      try {
        upstream.send(data, { binary: isBinary })
      } catch (err) {
        droppedFrames++
        console.warn('[voice-proxy:sdk] upstream send failed:', err.message)
        sendProxyStatus()
      }
    } else {
      const frame = Buffer.isBuffer(data) ? data : Buffer.from(data)
      pending.push({ data: frame, isBinary, queuedAt: Date.now() })
      pendingBytes += frame.length
      prunePending()
      sendProxyStatus()
    }
  })
  browserWs.on('close', closeBoth)
  browserWs.on('error', closeBoth)

  // There is nothing here to spawn and nothing to substitute: the bridge lives on
  // a machine this process does not own. Report the failure and let the caller
  // surface it — quietly switching Skip to another backend mid-sentence is
  // exactly what voice being explicitly opt-in exists to prevent.
  if (!bridgeUrl) {
    console.error('[voice] deepgram bridge unconfigured')
    reportBridgeUnavailable()
    closeBoth()
    return
  }

  let upstreamOpened = false
  upstream = new WebSocket(bridgeUrl, { rejectUnauthorized: false })
  upstream.on('open', () => {
    upstreamOpened = true
    prunePending()
    for (const { data, isBinary } of pending) {
      try {
        upstream.send(data, { binary: isBinary })
        flushedFrames++
      } catch (err) {
        droppedFrames++
        console.warn('[voice-proxy:sdk] pending audio flush failed:', err.message)
      }
    }
    pending.length = 0
    pendingBytes = 0
    sendProxyStatus()
  })
  upstream.on('message', (data, isBinary) => {
    if (browserWs.readyState === 1) {
      try {
        browserWs.send(data, { binary: isBinary })
      } catch (err) {
        console.warn('[voice-proxy:sdk] browser send failed:', err.message)
        closeBoth()
      }
    }
  })
  upstream.on('close', closeBoth)
  upstream.on('error', (err) => {
    console.warn('[voice-proxy:sdk] upstream error:', err.message)
    if (!upstreamOpened) {
      console.error(`[voice] deepgram bridge unreachable at ${bridgeUrl}`)
      reportBridgeUnavailable()
    }
    closeBoth()
  })
}

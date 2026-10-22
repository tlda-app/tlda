// The observer travels on the existing write callback, not in a message map.
const OBSERVER = Symbol('transport write observer')
const INSTALLED = Symbol('transport write observation installed')

function record(observer, phase, ws, detail = {}) {
  try {
    observer({
      phase, atMs: Date.now(), monoMs: performance.now(),
      senderState: ws._sender?._state ?? null,
      queuedFrames: ws._sender?._queue?.length ?? null,
      senderBufferedBytes: ws._sender?._bufferedBytes ?? null,
      socketWritableBytes: ws._socket?.writableLength ?? null,
      compressionNegotiated: !!ws._extensions?.['permessage-deflate'],
      ...detail,
    })
  } catch {
    // A failed observation must not change the send or its error handling.
    console.error('WebSocket transport observation failed; its timing is unavailable')
  }
}

function install(ws, observer) {
  const sender = ws._sender
  if (sender?.[INSTALLED]) return
  if (!sender || typeof sender.dispatch !== 'function' || typeof sender.sendFrame !== 'function') {
    record(observer, 'senderObservationUnavailable', ws)
    return
  }
  for (const [method, callbackIndex, phase] of [
    // dispatch requests compression; limiter, native work and callback wait
    // remain inside the interval before sendFrame, not separate measurements.
    ['dispatch', 3, 'senderDispatch'],
    ['sendFrame', 1, 'socketWriteStart'],
  ]) {
    const original = sender[method]
    sender[method] = function (...args) {
      const observe = args[callbackIndex]?.[OBSERVER]
      if (observe) record(observe, phase, ws, method === 'dispatch' ? { compress: !!args[1] } : {})
      return Reflect.apply(original, this, args)
    }
  }
  sender[INSTALLED] = true
}

export function sendWithTransportDiagnostics(ws, data, observer, callback) {
  if (!observer) return callback === undefined ? ws.send(data) : ws.send(data, callback)
  try { install(ws, observer) } catch { record(observer, 'senderObservationUnavailable', ws) }
  function written(...args) {
    // Callback execution is a local completion bound, not peer receipt. An
    // error may arrive without any socket write (for example, closed send).
    record(observer, 'socketWriteComplete', ws, { errorCode: args[0] ? String(args[0].code || 'write-error') : null })
    if (callback) return Reflect.apply(callback, this, args)
  }
  written[OBSERVER] = observer
  record(observer, 'sendCall', ws)
  try {
    return ws.send(data, written)
  } catch (error) {
    record(observer, 'sendThrow', ws, { errorCode: String(error?.code || 'send-error') })
    throw error
  }
}

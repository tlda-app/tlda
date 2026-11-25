// A send-text RPC can resolve with a refusal. Only a positive daemon receipt
// acknowledges dispatch. An RPC error can also arrive after input was written.
export async function terminalSubmitReply(operationId, sendText) {
  let message
  try {
    const result = await sendText()
    if (result?.ok === true) return { id: operationId, result }
    message = result?.ok === false
      ? `Terminal input declined. ${result.reason || result.message || 'The daemon returned ok=false.'}`
      : 'Terminal input outcome unknown. The daemon returned no dispatch receipt.'
  } catch (error) {
    message = `Terminal input outcome unknown. ${error?.message || String(error)}`
  }
  // Older terminal clients display the ordinary error frame. The current
  // composer also settles the request identified by this socket's operation.
  return { id: operationId, error: message, type: 'error', message }
}

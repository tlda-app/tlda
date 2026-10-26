// Diagnostic emission must never become a recovery/admission failure. A later
// successful record carries the failures since this emitter was created, so
// consumers can reject an incomplete timing series instead of calling it green.
export function createSourceTimingLog(log) {
  let loggingFailures = 0
  return (kind, detail) => {
    try {
      log.info(`[${kind}] ${JSON.stringify({ ...detail, loggingFailures })}`)
    } catch {
      loggingFailures++
    }
  }
}

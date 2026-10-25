// Node's fetch rejects with `TypeError: fetch failed` and puts the actual cause
// (ECONNREFUSED, ENOTFOUND, a TLS verification code, a timeout) on `error.cause`.
// A message that carries only "fetch failed" cannot be acted on by the reader,
// who is by definition the one who does not know where to look. Say which
// origin was being reached and what the system observed.
export function describeFetchError(error, url = null) {
  let origin = null
  try { origin = url ? new URL(url).origin : null } catch { /* a relative or malformed url names no origin */ }
  const message = error?.message || String(error)
  const cause = error?.cause
  const detail = cause
    ? [cause.code, cause.message && cause.message !== message ? cause.message : null].filter(Boolean).join(' ')
    : ''
  const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
  return [message, detail && `(${detail})`, timedOut ? '(timed out)' : '', origin && `while reaching ${origin}`]
    .filter(Boolean).join(' ')
}

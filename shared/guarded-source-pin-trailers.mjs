// guarded-source-pin-trailers.mjs — the caller's accepted-head pin, on the revision.
//
// A guarded source revision carries the accepted head its caller reviewed as a
// git trailer in the commit message body:
//
//   Tlda-Expected-Revision: <40-character Git SHA>
//   Tlda-Expected-Revision: null
//
// Absence means the commit predates guarding or its caller omitted the pin —
// the existing unguarded contract, unchanged. Explicit `null` means the caller
// reviewed an absent accepted head; it is distinct from absence by
// construction, so a first-head write cannot be confused with an unguarded one.
//
// This is metadata on the immutable proposal, not a registry: the pin travels
// with the revision through push, recovery and restart, and admission and
// publication read it from the commit they are judging. No journal, no API.
//
// Malformed or duplicate pins are rejected wherever they are read — the
// proposal push, admission, and publication — rather than being repaired or
// ignored, because a pin that cannot be read cannot be enforced.

export const GUARDED_SOURCE_PIN_TRAILER = 'Tlda-Expected-Revision'
export const GUARDED_SOURCE_PIN_NULL = 'null'

const SHA_RE = /^[0-9a-f]{40}$/i
const TRAILER_RE = /^Tlda-Expected-Revision:(.*)$/

function cleanSha(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return SHA_RE.test(trimmed) ? trimmed.toLowerCase() : null
}

export function formatGuardedSourcePinTrailer(pin) {
  if (pin === null) return `${GUARDED_SOURCE_PIN_TRAILER}: ${GUARDED_SOURCE_PIN_NULL}`
  const sha = cleanSha(pin)
  if (!sha) throw new Error('guarded source pin must be a 40-character Git SHA or explicit null')
  return `${GUARDED_SOURCE_PIN_TRAILER}: ${sha}`
}

export function parseGuardedSourcePinTrailer(message) {
  if (typeof message !== 'string' || !message) return { present: false, pin: undefined }
  const found = []
  for (const line of message.split('\n')) {
    const match = TRAILER_RE.exec(line.trim())
    if (!match) continue
    found.push(match[1].trim())
  }
  if (!found.length) return { present: false, pin: undefined }
  if (found.length > 1) {
    return { present: true, pin: undefined, error: `duplicate ${GUARDED_SOURCE_PIN_TRAILER} trailers (${found.length})` }
  }
  const [value] = found
  if (!value) return { present: true, pin: undefined, error: `malformed ${GUARDED_SOURCE_PIN_TRAILER}: empty pin` }
  if (value === GUARDED_SOURCE_PIN_NULL) return { present: true, pin: null }
  const sha = cleanSha(value)
  if (!sha) return { present: true, pin: undefined, error: `malformed ${GUARDED_SOURCE_PIN_TRAILER}: ${JSON.stringify(value)}` }
  return { present: true, pin: sha }
}

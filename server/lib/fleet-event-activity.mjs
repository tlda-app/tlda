/** The sender acted; receipt, reconnects and synthetic reports are not activity. */
export function isActualFleetActivity(type, metadata, text) {
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata) } catch { metadata = null }
  }
  const syntheticRateLimit = type === 'activity'
    && metadata?.tool === '_text'
    && /^You['’]ve hit your (?:session|usage|weekly|\d+-hour) limit\b/i.test(String(text || '').trim())
  return type !== 'login' && !metadata?.synthetic && !syntheticRateLimit
}

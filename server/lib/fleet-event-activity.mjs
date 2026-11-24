const USAGE_LIMIT_REFUSAL_RE = /^You['’]ve hit your (?:session|usage|weekly|\d+-hour) limit\b/i

function parsedMetadata(metadata) {
  if (typeof metadata !== 'string') return metadata
  try { return JSON.parse(metadata) } catch { return null }
}

/** Claude Code's usage-limit refusal, recorded as the agent's own text. */
export function isUsageLimitRefusal(type, metadata, text) {
  return type === 'activity'
    && parsedMetadata(metadata)?.tool === '_text'
    && USAGE_LIMIT_REFUSAL_RE.test(String(text || '').trim())
}

/** The sender acted; receipt, reconnects and synthetic reports are not activity. */
export function isActualFleetActivity(type, metadata, text) {
  metadata = parsedMetadata(metadata)
  return type !== 'login' && !metadata?.synthetic && !isUsageLimitRefusal(type, metadata, text)
}

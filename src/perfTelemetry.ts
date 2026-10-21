/** Keep script locations useful without URL credentials, queries or fragments. */
export function sanitizePerfUrl(value: string): string {
  if (!value) return value
  try {
    const url = new URL(value, 'https://telemetry.invalid/')
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return '[redacted-url]'
    if (/^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('//')) return url.origin + url.pathname
    return value.startsWith('/') ? url.pathname : url.pathname.slice(1)
  } catch {
    return '[redacted-url]'
  }
}

/** Used only at the existing performance upload boundaries, including toJSON output. */
export function stringifyPerfTelemetry(payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) => {
    if (key === 'resources' && Array.isArray(value)) {
      return value.map(resource => typeof resource === 'string' ? sanitizePerfUrl(resource) : null)
    }
    if (typeof value !== 'string') return value
    if (/^(href|url|src|sourceURL|scriptURL|documentURL)$/i.test(key)
      || /^(https?|wss?|file|blob|data|javascript):/i.test(value) || value.startsWith('//')) return sanitizePerfUrl(value)
    // Existing diagnostic errors/stacks can embed a URL rather than be one.
    return value.replace(/\b(?:https?|wss?):\/\/[^\s<>"'`]+/gi, sanitizePerfUrl)
  })
}

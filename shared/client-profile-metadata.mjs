// Versioned, fixed-size metadata only. Never spread an uploaded object into a
// profile: diagnostic payloads can also contain URLs, identities and content.
export function clientProfileMetadata(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) return null
  const number = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
  const integer = n => Number.isSafeInteger(n) && n >= 0 ? n : null
  const boolean = b => typeof b === 'boolean' ? b : null
  const visibility = s => s === 'visible' || s === 'hidden' ? s : 'unknown'
  if (typeof value.tabId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value.tabId)) return null
  const startedAtMs = number(value.startedAtMs), endedAtMs = number(value.endedAtMs)
  if (startedAtMs === null || endedAtMs === null || endedAtMs < startedAtMs) return null
  return {
    version: 1,
    tabId: value.tabId,
    ...profileIdentity(value),
    loadedSha: typeof value.loadedSha === 'string' && /^[a-f\d]{40}$/.test(value.loadedSha) ? value.loadedSha : null,
    buildDirty: boolean(value.buildDirty),
    timeOriginMs: number(value.timeOriginMs),
    startedAtMs, endedAtMs,
    sampleIntervalMs: number(value.sampleIntervalMs),
    sampleCount: integer(value.sampleCount),
    maxBufferSize: integer(value.maxBufferSize),
    worstTaskMs: number(value.worstTaskMs),
    longTaskObserver: boolean(value.longTaskObserver),
    startVisibility: visibility(value.startVisibility),
    endVisibility: visibility(value.endVisibility),
    visibilityChanges: integer(value.visibilityChanges),
    startFocused: boolean(value.startFocused),
    endFocused: boolean(value.endFocused),
    focusChanges: integer(value.focusChanges),
  }
}

/** Only the join keys; never arbitrary uploaded metadata or URLs. */
export function profileIdentity(value) {
  const result = {}
  if (typeof value?.sessionId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value.sessionId)) result.sessionId = value.sessionId
  if (value?.viewer && typeof value.viewer === 'object' && typeof value.viewer.id === 'string'
      && /^fleet:[A-Za-z0-9_-]{1,128}$/.test(value.viewer.id)) {
    result.viewer = { id: value.viewer.id,
      name: typeof value.viewer.name === 'string' ? value.viewer.name.slice(0, 160) : null }
  }
  if (typeof value?.automated === 'boolean') result.automated = value.automated
  return result
}

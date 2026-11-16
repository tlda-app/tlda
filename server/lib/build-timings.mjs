/**
 * End-to-end build pipeline timing normalization and assembly.
 *
 * Every unmeasured phase is `null` — never a fabricated `0` — and an omitted
 * record normalizes to `null` so server, daemon, and executor processes can
 * roll out independently without assuming every peer already emits timings.
 */

export function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  return new Date(parsed).toISOString()
}

function finiteMetricOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function knitrCacheStem(cacheRelative) {
  const normalized = String(cacheRelative || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '')
  if (!normalized) return null
  return normalized.endsWith('_cache') ? normalized.slice(0, -'_cache'.length) : normalized
}

export function normalizeKnitrCacheKept(entries) {
  if (!Array.isArray(entries)) return []
  const stems = new Set()
  for (const entry of entries) {
    const stem = knitrCacheStem(entry)
    if (stem) stems.add(stem)
  }
  return [...stems].sort()
}

export function normalizeInstanceTimings(raw) {
  if (!raw || typeof raw !== 'object') return null
  const normalized = {
    seedOutputMs: finiteMetricOrNull(raw.seedOutputMs),
    seedCachesMs: finiteMetricOrNull(raw.seedCachesMs),
    sourceMs: finiteMetricOrNull(raw.sourceMs),
    companionMs: finiteMetricOrNull(raw.companionMs),
    sourceFiles: finiteMetricOrNull(raw.sourceFiles),
    sourceBytes: finiteMetricOrNull(raw.sourceBytes),
  }
  return Object.values(normalized).some(value => value !== null) ? normalized : null
}

export function normalizeBuildTimings(raw) {
  if (!raw || typeof raw !== 'object') return null
  return {
    sourceSubmittedAt: normalizeIsoTimestamp(raw.sourceSubmittedAt),
    queuedAt: normalizeIsoTimestamp(raw.queuedAt),
    startedAt: normalizeIsoTimestamp(raw.startedAt),
    instanceReadyMs: finiteMetricOrNull(raw.instanceReadyMs),
    instance: normalizeInstanceTimings(raw.instance),
    renderMs: finiteMetricOrNull(raw.renderMs),
    stageRetainMs: finiteMetricOrNull(raw.stageRetainMs),
    linkMs: finiteMetricOrNull(raw.linkMs),
    knitrCacheKept: normalizeKnitrCacheKept(raw.knitrCacheKept),
    completedAt: normalizeIsoTimestamp(raw.completedAt),
  }
}

export function assembleBuildTimings({
  job = null,
  instanceTimings = null,
  adapterTimings = null,
  knitrCacheKept = null,
  completedAt = null,
} = {}) {
  const kept = [
    ...(Array.isArray(job?.knitrCacheKept) ? job.knitrCacheKept : []),
    ...(Array.isArray(instanceTimings?.knitrCacheKept) ? instanceTimings.knitrCacheKept : []),
    ...(Array.isArray(knitrCacheKept) ? knitrCacheKept : []),
  ]
  return normalizeBuildTimings({
    sourceSubmittedAt: job?.sourceSubmittedAt ?? null,
    queuedAt: job?.queuedAt ?? null,
    startedAt: job?.startedAt ?? null,
    instanceReadyMs: instanceTimings?.totalMs ?? instanceTimings?.instanceReadyMs ?? null,
    instance: instanceTimings
      ? {
          seedOutputMs: instanceTimings.seedOutputMs,
          seedCachesMs: instanceTimings.seedCachesMs,
          sourceMs: instanceTimings.sourceMs,
          companionMs: instanceTimings.companionMs,
          sourceFiles: instanceTimings.sourceFiles,
          sourceBytes: instanceTimings.sourceBytes,
        }
      : null,
    renderMs: adapterTimings?.renderMs ?? null,
    stageRetainMs: adapterTimings?.stageRetainMs ?? null,
    linkMs: adapterTimings?.linkMs ?? null,
    knitrCacheKept: kept,
    completedAt,
  })
}

export function buildCardMetadata(event, { cardWarnings = event?.warnings || [], figureFindings = [] } = {}) {
  const {
    name: docName,
    hash,
    summary,
    lintFindings = [],
    mirrorFailed,
    buildFailed,
    buildCancelled,
    sourceRevision,
    acceptSeq,
    katexError,
    errors = [],
    lastMirrorSuccess,
    lastBuildSuccess,
    buildFiles,
    timings,
  } = event || {}
  return {
    type: 'build_result',
    name: docName ?? null,
    hash: hash || null,
    summary: summary || null,
    lintFindings: [...lintFindings, ...figureFindings],
    mirrorFailed: mirrorFailed || null,
    buildFailed: buildFailed || null,
    ...(buildCancelled ? { buildCancelled: true, sourceRevision, acceptSeq } : {}),
    katexError: katexError || null,
    errors,
    warnings: cardWarnings,
    lastMirrorSuccess: lastMirrorSuccess || null,
    lastBuildSuccess: lastBuildSuccess || null,
    buildFiles: buildFiles || null,
    timings: normalizeBuildTimings(timings),
  }
}

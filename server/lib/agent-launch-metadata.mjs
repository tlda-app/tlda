const RECORDED_LAUNCH_META_KEYS = [
  'model',
  'effort',
  'modelOptions',
  'permissionGrant',
  'launchWarnings',
  'optionsRecorded',
  // Who minted the agent; the mint rule (mint-rule.mjs) reads it.
  'minted_by',
]

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function extractLaunchMetadataPatch(source) {
  if (!isPlainObject(source)) return null
  const nested = isPlainObject(source.launch_metadata) ? source.launch_metadata : null
  const patch = {}

  const rawModel = nested?.model ?? source.model
  if (typeof rawModel === 'string' && rawModel.trim()) {
    patch.model = rawModel.trim()
  }

  const rawOptions = nested?.modelOptions ?? source.modelOptions ?? source.model_options
  let cleanOptions = null
  if (isPlainObject(rawOptions)) {
    cleanOptions = {}
    for (const [key, value] of Object.entries(rawOptions)) {
      if (value != null && value !== '') cleanOptions[key] = String(value)
    }
  }

  const rawEffort = nested?.effort ?? source.effort
  if (typeof rawEffort === 'string' && rawEffort.trim()) {
    const trimmedEffort = rawEffort.trim()
    patch.effort = trimmedEffort
    if (!cleanOptions) cleanOptions = {}
    if (cleanOptions.effort == null) cleanOptions.effort = trimmedEffort
  } else if (cleanOptions?.effort) {
    patch.effort = cleanOptions.effort
  }

  const optionsRecorded = (nested?.optionsRecorded ?? source.optionsRecorded ?? source.options_recorded) === true
    || cleanOptions !== null
  if (optionsRecorded) {
    patch.optionsRecorded = true
    patch.modelOptions = cleanOptions || {}
  }

  const rawGrant = nested?.permissionGrant ?? source.permissionGrant ?? source.permission_grant
  if (typeof rawGrant === 'string' && rawGrant.trim()) {
    patch.permissionGrant = rawGrant.trim()
  } else if (isPlainObject(rawGrant)) {
    patch.permissionGrant = rawGrant
  }

  const rawWarnings = nested?.launchWarnings ?? source.launchWarnings ?? source.launch_warnings
  if (Array.isArray(rawWarnings) && rawWarnings.length > 0) {
    patch.launchWarnings = rawWarnings
  }

  // The daemon's mint record names who asked for the agent. Only an agent or
  // person id is recorded; a local CLI mint has no fleet requester.
  const rawMintedBy = nested?.mintedBy ?? source.mintedBy
  if (typeof rawMintedBy === 'string' && rawMintedBy.startsWith('fleet:')) {
    patch.minted_by = rawMintedBy
  }

  return Object.keys(patch).length > 0 ? patch : null
}

export function launchMetadataDiffPatch(existingMeta, source) {
  const patch = extractLaunchMetadataPatch(source)
  if (!patch) return null
  const base = isPlainObject(existingMeta) ? existingMeta : {}
  const diff = {}
  for (const [key, value] of Object.entries(patch)) {
    if (JSON.stringify(base[key]) !== JSON.stringify(value)) {
      diff[key] = value
    }
  }
  return Object.keys(diff).length > 0 ? diff : null
}

export function preserveRecordedLaunchMetadata(existingMeta, mergedMeta) {
  if (!isPlainObject(mergedMeta) || !isPlainObject(existingMeta)) return mergedMeta
  let out = mergedMeta
  for (const key of RECORDED_LAUNCH_META_KEYS) {
    if (existingMeta[key] !== undefined && existingMeta[key] !== null && (out[key] === undefined || out[key] === null)) {
      if (out === mergedMeta) out = { ...mergedMeta }
      out[key] = existingMeta[key]
    }
  }
  return out
}

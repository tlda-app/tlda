const DEFAULT_STRING_LIMIT = 16_000
const DEFAULT_DEPTH_LIMIT = 6
const DEFAULT_ARRAY_LIMIT = 80
const DEFAULT_OBJECT_KEYS_LIMIT = 120

// The bound is applied twice to an activity card -- on the daemon before
// sending (agent-runtime/activity-send.mjs) and on the server before storing --
// so a value it already bounded passes through unchanged: re-cut, its marker
// would count the old marker's characters, not what was cut.
// The digits are capped so a marker cannot itself carry an unbounded value
// past the bound.
const TRUNCATED_STRING_TAIL = /^\n\[truncated \d{1,15} chars\]$/
const TRUNCATED_ARRAY_ITEM = /^\[truncated \d{1,15} array items\]$/

function truncateString(value, limit) {
  if (typeof value !== 'string' || value.length <= limit) return value
  if (TRUNCATED_STRING_TAIL.test(value.slice(limit))) return value
  const omitted = value.length - limit
  return `${value.slice(0, limit)}\n[truncated ${omitted} chars]`
}

export function boundActivityPayload(value, options = {}, depth = 0) {
  const stringLimit = options.stringLimit ?? DEFAULT_STRING_LIMIT
  const depthLimit = options.depthLimit ?? DEFAULT_DEPTH_LIMIT
  const arrayLimit = options.arrayLimit ?? DEFAULT_ARRAY_LIMIT
  const objectKeysLimit = options.objectKeysLimit ?? DEFAULT_OBJECT_KEYS_LIMIT

  if (value == null) return value
  if (typeof value === 'string') return truncateString(value, stringLimit)
  if (typeof value !== 'object') return value
  if (depth >= depthLimit) return '[truncated nested value]'

  if (Array.isArray(value)) {
    const bounded = value.length === arrayLimit + 1 && typeof value[arrayLimit] === 'string' && TRUNCATED_ARRAY_ITEM.test(value[arrayLimit])
    const out = value.slice(0, arrayLimit).map(item => boundActivityPayload(item, options, depth + 1))
    if (bounded) out.push(value[arrayLimit])
    else if (value.length > arrayLimit) out.push(`[truncated ${value.length - arrayLimit} array items]`)
    return out
  }

  const out = {}
  const entries = Object.entries(value)
  const bounded = Number.isInteger(value.__truncatedKeys) && entries.length === objectKeysLimit + 1
  const kept = bounded ? entries.filter(([key]) => key !== '__truncatedKeys') : entries.slice(0, objectKeysLimit)
  for (const [key, item] of kept) {
    out[key] = boundActivityPayload(item, options, depth + 1)
  }
  if (bounded) out.__truncatedKeys = value.__truncatedKeys
  else if (entries.length > objectKeysLimit) out.__truncatedKeys = entries.length - objectKeysLimit
  return out
}

export function boundActivityMetadata({ tool, arg, input, usage, prettyResult, result, resultTaskId, origTool, status, duration, correlationId, project, sourceFile, preambleRef, activityLatency, inline_attachments }) {
  return {
    tool: tool || '',
    arg: boundActivityPayload(arg || ''),
    input: input == null ? null : boundActivityPayload(input),
    activityLatency,
    ...(usage ? { usage: boundActivityPayload(usage) } : {}),
    ...(prettyResult ? { prettyResult: boundActivityPayload(prettyResult) } : {}),
    ...(resultTaskId ? { resultTaskId: String(resultTaskId).slice(0, 80) } : {}),
    ...(result && typeof result === 'object' ? { result: boundActivityPayload(result, { arrayLimit: 20 }) } : {}),
    ...(origTool ? { origTool } : {}),
    ...(status ? { status } : {}),
    ...(duration ? { duration: boundActivityPayload(duration) } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(project ? { project } : {}),
    ...(sourceFile ? { sourceFile } : {}),
    ...(preambleRef ? { preambleRef: boundActivityPayload(preambleRef) } : {}),
    ...(inline_attachments?.length ? { inline_attachments: boundActivityPayload(inline_attachments) } : {}),
  }
}

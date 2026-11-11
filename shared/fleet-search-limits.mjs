export const MAX_THREAD_PAGE_SIZE = 500
// Thread pagination requests one extra row to detect continuation.
export const MAX_FLEET_SEARCH_ROWS = MAX_THREAD_PAGE_SIZE + 1

export function fleetSearchLimit(value = 50) {
  const limit = value ?? 50
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FLEET_SEARCH_ROWS) {
    throw new Error(`Fleet search limit must be an integer from 1 to ${MAX_FLEET_SEARCH_ROWS}; received ${String(value)}. Thread page_size must be at most ${MAX_THREAD_PAGE_SIZE}.`)
  }
  return limit
}

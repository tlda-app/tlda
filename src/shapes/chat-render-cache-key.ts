import { activityRenderCacheIdentity } from '../fleet/view-result.mjs'

// The macros' part of a chat render cache key, built once per macros object.
// The object is replaced, never mutated, when a preamble loads (see
// useProjectPreambleMacros and FleetChat's macrosByDoc), so its identity is its
// content. Building it per activity group sorted every macro for every group on
// every rebuild of the chat's items — 13% of the tab's JS in Skip's profile.
const macrosCacheKeyByObject = new WeakMap<Record<string, string>, string>()

export function macrosCacheKey(macros: Record<string, string>): string {
  let key = macrosCacheKeyByObject.get(macros)
  if (key === undefined) {
    key = String(Object.entries(macros).sort())
    macrosCacheKeyByObject.set(macros, key)
  }
  return key
}

// The key FleetChat's activity-group render cache is read and written under.
export function activityGroupCacheKey(
  contentRenderKey: string,
  activityPreamble: string | null | undefined,
  activityMacros: Record<string, string>,
  activityGroup: readonly unknown[],
): string {
  return [
    contentRenderKey,
    activityPreamble || '',
    macrosCacheKey(activityMacros),
    activityGroup.map(activityRenderCacheIdentity).join(','),
  ].join('::')
}

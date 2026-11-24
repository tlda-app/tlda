// Retired model aliases, resolved to their current alias at READ time.
//
// `metadata.model` on a server agent row records, by alias, the model the
// agent ran under — frozen at mint, never rewritten. A rename therefore
// splits the fleet into before-and-after: rows minted under the old alias
// keep it forever, and every surface that prints the recorded string shows
// two names for one model (2026-09-26: `muse-meta` rows beside `muse` rows,
// all `muse-spark-1.3-contributor`).
//
// The fix is not another migration — the next rename would need one again.
// Readers resolve the recorded string through this map before display, so a
// rename is one entry here and every surface shows the current name without
// touching a row. On the next rename, add the retired alias as a key mapped
// to the alias that replaced it; nothing else changes.
//
// Keys are exact recorded strings. Values must be live ledger aliases.
// Consumers: the agents panel (`formatFleetAgentModel`) and the fleet-table
// roster (`fleet-roster-truth.mjs`).
export const GEMINI_MODELS = Object.freeze(['carbon', 'argon', 'hydrogen', 'neon'])

export const MODEL_FAMILY_ALIASES = Object.freeze({
  gemini: GEMINI_MODELS,
})

export const RETIRED_MODEL_ALIASES = {
  // 2026-09-26: `muse-meta` (Meta harness) became `muse`; the old
  // Claude-harness `muse` became `muse-claude` and was then removed.
  'muse-meta': 'muse',
  // Raw provider IDs for the Gemini 4 family resolve to their canonical
  // model aliases (`carbon`, `argon`, `hydrogen`, `neon`).
  'gemini-4-carbon': 'carbon',
  'gemini-4-argon': 'argon',
  'gemini-4-hydrogen': 'hydrogen',
  'gemini-4-neon': 'neon',
}

export function resolveModelAlias(name) {
  if (name == null) return name
  const key = String(name)
  if (Object.hasOwn(RETIRED_MODEL_ALIASES, key)) return RETIRED_MODEL_ALIASES[key]
  const lower = key.toLowerCase()
  return Object.hasOwn(RETIRED_MODEL_ALIASES, lower) ? RETIRED_MODEL_ALIASES[lower] : key
}

export function expandModelSelector(selector) {
  if (selector == null) return []
  const raw = String(selector).trim().toLowerCase()
  if (!raw) return []
  const canonical = String(resolveModelAlias(raw)).toLowerCase()
  const canonicals = Object.hasOwn(MODEL_FAMILY_ALIASES, canonical)
    ? [canonical, ...MODEL_FAMILY_ALIASES[canonical]]
    : [canonical]
  const out = [...canonicals]
  for (const [retired, target] of Object.entries(RETIRED_MODEL_ALIASES)) {
    const retiredLower = retired.toLowerCase()
    const targetLower = String(target).toLowerCase()
    if (canonicals.includes(targetLower) && !out.includes(retiredLower)) {
      out.push(retiredLower)
    }
  }
  if (!out.includes(raw)) out.push(raw)
  return out
}

export function matchesModelSelector(recordedModel, selector) {
  if (recordedModel == null || selector == null) return false
  const recorded = String(recordedModel).trim().toLowerCase()
  if (!recorded) return false
  const canonical = String(resolveModelAlias(recorded)).toLowerCase()
  const expanded = expandModelSelector(selector)
  return expanded.includes(recorded) || expanded.includes(canonical)
}

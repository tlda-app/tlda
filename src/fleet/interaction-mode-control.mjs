import {
  DEFAULT_MINT_MODE,
  MODES,
  MODE_GLYPHS,
  MODE_LABELS,
  isEnforcedHarness,
} from '../../shared/agent-mode.mjs'

export const MODE_SHORT_LABELS = Object.freeze({
  talk: 'Talk',
  look: 'Look',
  write: 'Write',
})

export const INTERACTION_MODE_OPTIONS = Object.freeze(
  MODES.map(mode => Object.freeze({
    mode,
    glyph: MODE_GLYPHS[mode],
    shortLabel: MODE_SHORT_LABELS[mode] || mode,
    label: MODE_LABELS[mode] || mode,
  })),
)

export function agentSupportsInteractionMode(agent) {
  if (!agent || typeof agent !== 'object' || agent.human) return false
  if (!agent.id || typeof agent.id !== 'string') return false
  const explicitHarness = String(
    agent?.metadata?.kind
    || agent?.metadata?.harness
    || agent?.kind
    || agent?.harness
    || '',
  ).trim().toLowerCase()
  if (explicitHarness) return isEnforcedHarness(explicitHarness)
  const model = String(agent?.metadata?.model || '').trim().toLowerCase()
  if (model === 'bot' || model.startsWith('goose')) return false
  return true
}

function defaultResolveByLabel(label, agents = []) {
  if (!label) return []
  if (label.startsWith('fleet:')) {
    const exact = agents.find(a => a?.id === label)
    return exact ? [exact] : []
  }
  const byName = agents.filter(a => (a?.friendly_name || a?.name) === label || a?.id === label)
  if (byName.length) return [byName.find(a => !a.dead) || byName[0]]
  return agents.filter(a => !a?.human && Array.isArray(a?.labels) && a.labels.includes(label))
}

function pickSingleNonHumanAgent(candidates) {
  const unique = []
  const seen = new Set()
  for (const agent of candidates) {
    if (!agent || agent.human || !agent.id || seen.has(agent.id)) continue
    seen.add(agent.id)
    unique.push(agent)
  }
  if (unique.length === 0) return null
  const live = unique.filter(a => !a.dead)
  const pool = live.length > 0 ? live : unique
  if (pool.length !== 1) return null
  return agentSupportsInteractionMode(pool[0]) ? pool[0] : null
}

/**
 * Resolve the single target agent for the composer interaction-mode control.
 * Returns null for human-only threads, multi-agent broadcasts, global views,
 * and unenforced harnesses (such as retired `goose` or local `bot`).
 *
 * @param {{
 *   sendTargets?: any[],
 *   filter?: any[],
 *   agents?: any[],
 *   resolveTargetAgents?: (label: string, agents: any[]) => any[],
 * }} [options]
 */
export function resolveInteractionModeTargetAgent({
  sendTargets = [],
  filter = [],
  agents = [],
  resolveTargetAgents = defaultResolveByLabel,
} = {}) {
  const list = Array.isArray(agents) ? agents : []
  const targets = Array.isArray(sendTargets) ? sendTargets.filter(Boolean) : []
  if (targets.length > 0) {
    const matched = []
    for (const label of targets) {
      const resolved = resolveTargetAgents(label, list) || []
      matched.push(...resolved)
    }
    return pickSingleNonHumanAgent(matched)
  }

  // Fallback when sendTargets is empty (e.g. a single-agent `from:` filter):
  // collect every non-human agent referenced across filter clauses; show only
  // when they resolve to one unambiguous enforced agent.
  const filterLabels = []
  for (const clause of Array.isArray(filter) ? filter : []) {
    if (!Array.isArray(clause)) continue
    for (const term of clause) {
      const label = Array.isArray(term) ? term[1] : null
      if (typeof label === 'string' && label.trim()) filterLabels.push(label.trim())
    }
  }
  if (filterLabels.length === 0) return null
  const matched = []
  for (const label of filterLabels) {
    const resolved = resolveTargetAgents(label, list) || []
    matched.push(...resolved)
  }
  return pickSingleNonHumanAgent(matched)
}

/**
 * Derive the displayed mode (`talk` | `look` | `write`) and whether the server
 * has an explicit recorded row, combining optimistic UI state, live `agents`
 * store metadata, and initial GET response fallback.
 *
 * @param {{
 *   agent?: any,
 *   fetchedState?: any,
 *   optimisticState?: any,
 * }} [options]
 */
export function effectiveInteractionModeState({
  agent = null,
  fetchedState = null,
  optimisticState = null,
} = {}) {
  const serverMeta = agent?.metadata?.interactionMode
  const serverValid = serverMeta && MODES.includes(serverMeta.mode) ? serverMeta : null
  const fetchedValid = fetchedState && MODES.includes(fetchedState.mode) ? fetchedState : null

  const authoritative = (() => {
    if (serverValid && fetchedValid) {
      return (Number(fetchedValid.revision) || 0) > (Number(serverValid.revision) || 0)
        ? fetchedValid
        : serverValid
    }
    return serverValid || fetchedValid || null
  })()

  if (optimisticState && optimisticState.agentId === agent?.id && MODES.includes(optimisticState.mode)) {
    const authRev = Number(authoritative?.revision) || 0
    const baseRev = Number(optimisticState.baseRevision) || 0
    if (authRev <= baseRev) {
      return {
        mode: optimisticState.mode,
        recorded: true,
        pending: Boolean(optimisticState.pending),
        revision: authoritative?.revision ?? null,
        error: optimisticState.error || null,
      }
    }
  }

  if (authoritative) {
    return {
      mode: authoritative.mode,
      recorded: true,
      pending: false,
      revision: authoritative.revision ?? null,
      error: optimisticState?.agentId === agent?.id ? optimisticState?.error || null : null,
    }
  }

  return {
    mode: DEFAULT_MINT_MODE,
    recorded: false,
    pending: false,
    revision: null,
    error: optimisticState?.agentId === agent?.id ? optimisticState?.error || null : null,
  }
}

/**
 * @param {string} agentId
 * @param {{ apiBase?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function fetchAgentInteractionMode(agentId, { apiBase = '', fetchImpl = fetch } = {}) {
  const url = `${apiBase}/api/fleet/agents/${encodeURIComponent(agentId)}/interaction-mode`
  const res = await fetchImpl(url)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`)
  }
  return body?.interactionMode ?? null
}

/**
 * @param {string} agentId
 * @param {string} mode
 * @param {{ setBy?: string | null, apiBase?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function postAgentInteractionMode(agentId, mode, { setBy = null, apiBase = '', fetchImpl = fetch } = {}) {
  const url = `${apiBase}/api/fleet/agents/${encodeURIComponent(agentId)}/interaction-mode`
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, ...(setBy ? { setBy } : {}) }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`)
  }
  return body?.interactionMode ?? null
}

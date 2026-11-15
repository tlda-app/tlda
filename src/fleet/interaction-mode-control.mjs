import {
  MODES,
  MODE_GLYPHS,
  MODE_LABELS,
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

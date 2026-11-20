const MAX_ACTOR_LEN = 200

/**
 * @param {unknown} value
 * @returns {string}
 */
function usableActor(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id || id.length > MAX_ACTOR_LEN || /\s/.test(id)) return ''
  return id
}

/**
 * Resolve the revision writer named by a browser editor session.
 *
 * Pooled Playwright tabs (`?pw=1`) stamp a synthetic `name=` solely to isolate
 * their canvas shapes (`isMyFleetShape`); when driven by a fleet agent, `pw`
 * also passes `pwAgent=<fleet-id-or-name>` so saves through `source-room`
 * credit the real editing agent rather than the synthetic human tab row.
 * Ordinary browser tabs ignore `pwAgent` and use `fallback`.
 *
 * @param {{ search?: string, fallback?: string | null }} [options]
 * @returns {string}
 */
export function resolveBrowserEditorActor({ search = '', fallback = '' } = {}) {
  try {
    const params = new URLSearchParams(String(search || ''))
    if (params.get('pw') === '1') {
      const pwAgent = usableActor(params.get('pwAgent'))
      if (pwAgent) return pwAgent
    }
  } catch {
    // Malformed search string falls back to ordinary identity.
  }
  return usableActor(fallback)
}

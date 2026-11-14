import fs from 'node:fs'
import path from 'node:path'

// The guidance surface (class, math, app, guidance, ops, …) an agent's harness
// config was generated for. Generated harness directories live at
// ~/.tlda/configs[-team]/<surface>/<harness>/ and carry a .guidance-manifest.json
// naming the surface; the path pattern is the fallback when the marker is absent.
// Returns null when no surface can be established.
export const SURFACE_PATH_PATTERN = /\.tlda\/configs[^/]*\/([^/]+)\//

export function surfaceFromPath(value) {
  const m = String(value || '').replace(/\\/g, '/').match(SURFACE_PATH_PATTERN)
  return m ? m[1] : null
}

export function resolveAgentSurface(env = process.env, { readFile = file => fs.readFileSync(file, 'utf8') } = {}) {
  const dirs = [env.TLDA_AGENT_CONFIG_DIR, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].filter(Boolean)
  for (const dir of dirs) {
    try {
      const surface = JSON.parse(readFile(path.join(dir, '.guidance-manifest.json')))?.surface
      if (typeof surface === 'string' && surface) return surface
    } catch { /* no readable marker here — try the next directory, then the path */ }
  }
  for (const dir of dirs) {
    const surface = surfaceFromPath(dir.endsWith('/') ? dir : dir + '/')
    if (surface) return surface
  }
  return null
}

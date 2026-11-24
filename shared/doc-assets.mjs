/**
 * doc-assets.mjs — single source of truth for resolving a doc's output assets
 * on disk.
 *
 * Imported by BOTH the server asset route (server/unified-server.mjs) and the
 * MCP disk reader (mcp-server/data-source.mjs). Before this module the two had
 * separate copies of the bare→texBase alias: the server route aliased bare
 * metadata names to the primary target's prefixed file, but data-source did
 * not — so `lookup.json` resolved over HTTP yet returned null in disk mode,
 * and line→page anchoring (`scroll_to_line` / `add_note`) silently failed on
 * single-machine setups. One resolver kills that divergence.
 */

import { existsSync, readFileSync } from 'fs'
import { access, readFile } from 'fs/promises'
import { join } from 'path'

/**
 * Project-level metadata files that predate multi-target builds. Viewer and
 * MCP code request them by bare name; on disk they carry the primary target's
 * texBase prefix (e.g. `bregman-lower-bound-lookup.json`). This set is the
 * only place that aliasing is declared.
 */
export const BARE_METADATA = new Set([
  'lookup.json', 'macros.json', 'proof-info.json',
  'source-map.json', 'theorem-map.json',
])

/**
 * The texBase of a project's primary tex target, or null.
 *
 * Read from `targets`, which is what the build actually recorded. It used to be
 * derived from a single configured file with `main.tex` as a default, and that
 * is wrong in both directions: on a project with two documents it answered for
 * whichever one that field named, and on a project with no such document it
 * returned a confident `main` for a document that does not exist. The second is
 * how an asset lookup silently resolved to a name nothing had ever built.
 *
 * Null when nothing has built, which every caller already handles -- there is no
 * default, because a guessed document name is the defect.
 */
function texBaseOf(project) {
  const targets = Array.isArray(project?.targets) ? project.targets : []
  return targets.map(target => target?.texBase).find(Boolean) || null
}

/** basename of the project's primary tex target (e.g. 'bregman-lower-bound'), or null. */
export function primaryTexBase(projectsDir, name) {
  try {
    return texBaseOf(JSON.parse(readFileSync(join(projectsDir, name, 'project.json'), 'utf8')))
  } catch {
    return null
  }
}

/**
 * Resolve a logical doc-asset name to its absolute on-disk path under the
 * project's output/ dir. For BARE_METADATA names, falls back to the primary
 * target's prefixed file. Returns the existing path, or null if neither the
 * direct nor the aliased file exists.
 *
 * @param {string} projectsDir absolute path to the server/projects dir
 * @param {string} name        project (doc) name
 * @param {string} logicalName requested asset filename (bare or prefixed)
 */
export function resolveAsset(projectsDir, name, logicalName) {
  const outDir = join(projectsDir, name, 'output')
  const direct = join(outDir, logicalName)
  if (existsSync(direct)) return direct
  if (BARE_METADATA.has(logicalName)) {
    const base = primaryTexBase(projectsDir, name)
    if (base) {
      const aliased = join(outDir, `${base}-${logicalName}`)
      if (existsSync(aliased)) return aliased
    }
  }
  return null
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function resolveAssetAsync(projectsDir, name, logicalName) {
  const outDir = join(projectsDir, name, 'output')
  const direct = join(outDir, logicalName)
  if (await exists(direct)) return direct
  if (!BARE_METADATA.has(logicalName)) return null
  // The same primary-target read as the sync resolver: a mainFile-derived
  // base answered for whichever document that field named and defaulted to a
  // document nothing had built. The two resolvers must agree.
  let base = null
  try {
    base = texBaseOf(JSON.parse(await readFile(join(projectsDir, name, 'project.json'), 'utf8')))
  } catch {
    return null
  }
  if (!base) return null
  const aliased = join(outDir, `${base}-${logicalName}`)
  return await exists(aliased) ? aliased : null
}

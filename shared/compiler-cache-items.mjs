// ONE definition of what a build's compiler cache consists of.
//
// Three legs read this set — the executor's hand-back, the executor's
// invalidation, and the server's seed into a fresh instance — and before this
// module they each spelled it separately. That divergence is not hypothetical:
// the seed learned that Quarto writes under the project root in `7a81af538` and
// the hand-back did not until `873604b65`, four hours later, so for those four
// hours the seed read a level nothing wrote to and every build reported
// `caches 0ms` while carrying nothing.
//
// A leg that needs a different set has found a product question, not a reason to
// copy this list.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Items named by a fixed path, relative to the level they live at.
 *
 * `output` is the render tree and sits at the project top level. The rest are
 * Quarto's own state and live under the QUARTO project root, which is the
 * `source/` directory because `_quarto.yml` is there — measured on the real
 * course: `_freeze` 112K, `.quarto/idx` 2.9M, `xref` 12K, `cites` 4.0K, all
 * absent at the top level. `build-cache` and `.biber-par-cache` were absent at
 * both levels there, so nothing in that measurement says which level a LaTeX
 * project uses.
 */
export const CACHED_ITEMS = [
  'output',
  'build-cache',
  '.biber-par-cache',
  '_freeze',
  '.quarto/xref',
  '.quarto/idx',
  '.quarto/cites',
]

/**
 * The levels each named item is looked for at, relative to a project directory.
 *
 * Both, in this order, because an item is taken from whichever level the tree
 * actually has it at and written to the SAME relative level. A format whose cache
 * sits at the top is therefore unchanged by the Quarto fix.
 */
export const CACHE_LEVELS = ['', 'source']

/**
 * Knitr chunk-cache directories under a Quarto project root, relative to it.
 *
 * These cannot be named by a fixed path: knitr writes `<stem>_cache/` beside each
 * document and only when that document sets `cache: true`, so the set depends on
 * the content. This is the cache that decides whether R re-runs, which is the
 * whole of the warm-render question.
 *
 * No depth limit — nothing in the supported source layout establishes one, and a
 * cutoff silently misses a deeper cache. The skips are the trees that are never
 * source: `.quarto` holds a freeze mirror measured at 450MB on the real course,
 * `_freeze` is carried whole by name above, and `output` is the render tree.
 *
 * Only ENOENT is tolerated. Catching every error would make a permission or I/O
 * failure read as "this project has no chunk caches", which is the silent
 * fallback that turns a cold render into a mystery instead of a report.
 */
export function chunkCacheDirectories(root, prefix = '') {
  const found = []
  let entries = []
  try {
    entries = readdirSync(join(root, prefix), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return found
    throw new Error(
      `[cache] cannot read ${join(root, prefix)} while looking for chunk caches: ${error?.message || error}`,
      { cause: error },
    )
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === '.quarto' || entry.name === '.git' || entry.name === '_freeze' || entry.name === 'output') continue
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.name.endsWith('_cache')) found.push(relative)
    else found.push(...chunkCacheDirectories(root, relative))
  }
  return found
}

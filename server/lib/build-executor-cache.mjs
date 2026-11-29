import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { CACHED_ITEMS, chunkCacheDirectories, levelsFor } from '../../shared/compiler-cache-items.mjs'
import { normalizeKnitrCacheKept } from './build-timings.mjs'
import { cloneTree } from './tree-clone.mjs'

// What the workspace cache holds, and what the previous build wrote it for.
// The items are exactly the ones `materializeBuildInstance` seeds from, so this
// list and that one are the same set said twice — if they diverge, the seed
// silently stops carrying something and every build gets slower with nothing to
// read about it.
export const SEED_MARKER = '.executor-seed.json'

export function readSeedMarker(projectWorkspace) {
  const path = join(projectWorkspace, SEED_MARKER)
  if (!existsSync(path)) return null
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function companionFigureRelative(cacheRelative) {
  return cacheRelative.replace(/_cache$/, '_files')
}

/**
 * Bring the workspace to a state the build can seed from, and say which.
 *
 * `CACHED_ITEMS` (`output`, `_freeze`, `.quarto/*`, LaTeX caches) are reusable
 * only when they were written for the revision the server currently publishes.
 * Knitr's per-document `<stem>_cache/` directories key every entry by
 * `<label>_<32-hex-md5>` of chunk options, code, and `cache.extra`, so knitr
 * owns their validity across revisions — wiping them on a `publishedHead`
 * advance (such as a source-only skip commit) forces a cold R rebuild of
 * unchanged chunks. Their paired `<stem>_files` figure directories are carried
 * beside `<stem>_cache` before `output/` is removed, because a knitr cache hit
 * emits figure markup without re-rendering plot files.
 */
//
// `clearedAt` is the project record's `compilerCacheClearedAt`, stamped by
// `tlda project clear-cache`. That command runs on the server and cannot reach
// this workspace, which may be on another machine; the stamp rides the job
// instead. A cache seeded before the stamp is discarded whole, knitr chunk
// caches included, so the build after a clear starts as cold as the command says.
export function reconcileCache(projectWorkspace, publishedHead, retainedRenderHead = null, { clearedAt = null } = {}) {
  const workspaceSource = join(projectWorkspace, 'source')
  const marker = readSeedMarker(projectWorkspace)
  if (clearedAt && !(marker?.clearedAt && marker.clearedAt >= clearedAt)) {
    for (const item of CACHED_ITEMS) {
      for (const relative of levelsFor(item)) rmSync(join(projectWorkspace, relative, item), { recursive: true, force: true })
    }
    for (const cacheRelative of chunkCacheDirectories(workspaceSource)) {
      rmSync(join(workspaceSource, ...cacheRelative.split('/')), { recursive: true, force: true })
    }
    rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
    return { warm: false, reason: `the project's compiler caches were cleared at ${clearedAt}`, knitrCacheKept: normalizeKnitrCacheKept([]) }
  }
  const knitrCacheKept = normalizeKnitrCacheKept(chunkCacheDirectories(workspaceSource))
  // A source-only acceptance leaves the same published paper in place.
  if (marker?.revision && (marker.revision === publishedHead || marker.revision === retainedRenderHead)) {
    return { warm: true, reason: `cache holds ${marker.revision.slice(0, 12)}`, knitrCacheKept }
  }
  const workspaceOutput = join(projectWorkspace, 'output')
  for (const cacheRelative of chunkCacheDirectories(workspaceSource)) {
    const companion = companionFigureRelative(cacheRelative)
    const fromOutput = join(workspaceOutput, ...companion.split('/'))
    const intoSource = join(workspaceSource, ...companion.split('/'))
    if (existsSync(fromOutput)) {
      rmSync(intoSource, { recursive: true, force: true })
      mkdirSync(dirname(intoSource), { recursive: true })
      cpSync(fromOutput, intoSource, { recursive: true, verbatimSymlinks: true })
    }
  }
  // CLEARED AT BOTH LEVELS, symmetric with `cacheFromInstance`. That function
  // writes each item at whichever level the instance had it — `output` at the top,
  // `_freeze` and `.quarto/*` under `source/` where Quarto puts them — so
  // clearing only the top level would leave a stale `source/` cache from a
  // DIFFERENT revision in place while the marker says the cache is cold.
  for (const item of CACHED_ITEMS) {
    for (const relative of levelsFor(item)) {
      rmSync(join(projectWorkspace, relative, item), { recursive: true, force: true })
    }
  }
  rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
  return {
    warm: false,
    reason: marker?.revision
      ? `cache holds ${marker.revision.slice(0, 12)} but the published head is ${publishedHead ? publishedHead.slice(0, 12) : 'unset'}`
      : 'no cache',
    knitrCacheKept,
  }
}

/**
 * Take the tree this build produced into the workspace cache.
 *
 * Done after the server confirms publication, before its reply releases the
 * worker to remove its instance. A superseded build never enters this path:
 * it must not displace the cache that belongs to the published revision.
 */
export function cacheFromInstance(projectWorkspace, instanceProject, revision, { clearedAt = null } = {}) {
  // Invalidate before replacing any bytes. A failed copy (for example ENOSPC)
  // must not leave the previous revision's marker certifying a partial tree.
  rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
  // THE LEVEL. `output` sits at `<instanceProject>/output`, but Quarto writes
  // `_freeze` and `.quarto/*` under the PROJECT ROOT, which is
  // `<instanceProject>/source` — `_quarto.yml` lives there. Each item is taken
  // from whichever level the instance actually has it at and written to the
  // same relative level, so a format whose cache sits at the top is unchanged.
  for (const item of CACHED_ITEMS) {
    for (const relative of levelsFor(item)) {
      const from = join(instanceProject, relative, item)
      const to = join(projectWorkspace, relative, item)
      // ABSENCE IS REPRESENTED, not skipped: the cache must mirror the instance,
      // so an item this revision did not produce is removed.
      if (!existsSync(from)) {
        rmSync(to, { recursive: true, force: true })
        continue
      }
      rmSync(to, { recursive: true, force: true })
      mkdirSync(join(to, '..'), { recursive: true })
      cpSync(from, to, { recursive: true, verbatimSymlinks: true })
    }
  }
  // KNITR'S CHUNK CACHE, which `CACHED_ITEMS` cannot name: `<stem>_cache/`
  // beside each document. Mirror the instance's produced set, and clear any
  // `<stem>_files` companion salvaged by `reconcileCache` now that fresh
  // `output/` holds the rendered figures again.
  const workspaceSource = join(projectWorkspace, 'source')
  const existing = chunkCacheDirectories(workspaceSource)
  const produced = new Set(chunkCacheDirectories(join(instanceProject, 'source')))
  for (const cacheRelative of new Set([...existing, ...produced])) {
    const companion = companionFigureRelative(cacheRelative)
    rmSync(join(workspaceSource, ...companion.split('/')), { recursive: true, force: true })
  }
  for (const stale of existing) {
    if (!produced.has(stale)) rmSync(join(workspaceSource, stale), { recursive: true, force: true })
  }
  for (const relative of produced) {
    const from = join(instanceProject, 'source', relative)
    const to = join(workspaceSource, relative)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
  }
  writeFileSync(join(projectWorkspace, SEED_MARKER), JSON.stringify({ version: 1, revision, ...(clearedAt ? { clearedAt } : {}) }))
}

/**
 * Async copy-on-write counterpart to `cacheFromInstance` for the executor event
 * loop (`cp -cRP` on APFS via `cloneTree` instead of synchronous byte copying
 * across 50–600 MB of `output/` and `<stem>_cache/`).
 */
export async function cacheFromInstanceAsync(projectWorkspace, instanceProject, revision, { cloneImpl = cloneTree, clearedAt = null } = {}) {
  rmSync(join(projectWorkspace, SEED_MARKER), { force: true })
  for (const item of CACHED_ITEMS) {
    for (const relative of levelsFor(item)) {
      const from = join(instanceProject, relative, item)
      const to = join(projectWorkspace, relative, item)
      if (!existsSync(from)) {
        rmSync(to, { recursive: true, force: true })
        continue
      }
      rmSync(to, { recursive: true, force: true })
      mkdirSync(join(to, '..'), { recursive: true })
      await cloneImpl(from, to)
    }
  }
  const workspaceSource = join(projectWorkspace, 'source')
  const existing = chunkCacheDirectories(workspaceSource)
  const produced = new Set(chunkCacheDirectories(join(instanceProject, 'source')))
  for (const cacheRelative of new Set([...existing, ...produced])) {
    const companion = companionFigureRelative(cacheRelative)
    rmSync(join(workspaceSource, ...companion.split('/')), { recursive: true, force: true })
  }
  for (const stale of existing) {
    if (!produced.has(stale)) rmSync(join(workspaceSource, stale), { recursive: true, force: true })
  }
  for (const relative of produced) {
    const from = join(instanceProject, 'source', relative)
    const to = join(workspaceSource, relative)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(join(to, '..'), { recursive: true })
    await cloneImpl(from, to)
  }
  writeFileSync(join(projectWorkspace, SEED_MARKER), JSON.stringify({ version: 1, revision, ...(clearedAt ? { clearedAt } : {}) }))
}

import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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

// REPLACED WHOLE, NEVER EDITED IN PLACE. A concurrent build seeds its instance
// by cloning these trees path by path while a publication refreshes them, and
// an in-place refresh (remove, then copy) let that clone walk a half-removed
// tree: survival-balancing on 2026-11-30 failed with `cp: … No such file or
// directory` for dozens of `.biber-par-cache` files. A new tree is built beside
// the old one and renamed into place; an old tree is renamed away before it is
// deleted. Each change gives the path a new inode, which is what the reader
// (`carryWhole` in build-instance.mjs) checks to know its copy is one tree.
let sideSequence = 0
function sidePath(path, kind) {
  sideSequence += 1
  return `${path}.${kind}-${process.pid}-${Date.now()}-${sideSequence}`
}

export function retireTree(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const retired = sidePath(path, 'retired')
  try {
    renameSync(path, retired)
  } catch (error) {
    // Another writer retired it first.
    if (error?.code === 'ENOENT') return
    throw error
  }
  rmSync(retired, { recursive: true, force: true })
}

function installTree(staged, path) {
  // Two publications of one project can refresh at once. Whichever rename
  // lands second finds the first's tree in place and retires it in turn, so
  // the path always ends up holding one writer's whole tree.
  for (let attempt = 1; ; attempt += 1) {
    retireTree(path)
    try {
      renameSync(staged, path)
      return
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error?.code) || attempt >= 5) {
        rmSync(staged, { recursive: true, force: true })
        throw error
      }
    }
  }
}

export async function replaceTree(path, fill) {
  mkdirSync(dirname(path), { recursive: true })
  const staged = sidePath(path, 'incoming')
  try {
    await fill(staged)
  } catch (error) {
    rmSync(staged, { recursive: true, force: true })
    throw error
  }
  installTree(staged, path)
}

function replaceTreeSync(path, fill) {
  mkdirSync(dirname(path), { recursive: true })
  const staged = sidePath(path, 'incoming')
  try {
    fill(staged)
  } catch (error) {
    rmSync(staged, { recursive: true, force: true })
    throw error
  }
  installTree(staged, path)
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
      for (const relative of levelsFor(item)) retireTree(join(projectWorkspace, relative, item))
    }
    for (const cacheRelative of chunkCacheDirectories(workspaceSource)) {
      retireTree(join(workspaceSource, ...cacheRelative.split('/')))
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
      retireTree(join(projectWorkspace, relative, item))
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
        retireTree(to)
        continue
      }
      replaceTreeSync(to, staged => cpSync(from, staged, { recursive: true, verbatimSymlinks: true }))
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
    if (!produced.has(stale)) retireTree(join(workspaceSource, stale))
  }
  for (const relative of produced) {
    const from = join(instanceProject, 'source', relative)
    const to = join(workspaceSource, relative)
    replaceTreeSync(to, staged => cpSync(from, staged, { recursive: true, verbatimSymlinks: true }))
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
        retireTree(to)
        continue
      }
      await replaceTree(to, staged => cloneImpl(from, staged))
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
    if (!produced.has(stale)) retireTree(join(workspaceSource, stale))
  }
  for (const relative of produced) {
    const from = join(instanceProject, 'source', relative)
    const to = join(workspaceSource, relative)
    await replaceTree(to, staged => cloneImpl(from, staged))
  }
  writeFileSync(join(projectWorkspace, SEED_MARKER), JSON.stringify({ version: 1, revision, ...(clearedAt ? { clearedAt } : {}) }))
}

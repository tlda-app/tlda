// One object store shared by every executor workspace's revision git.
//
// Each workspace keeps its own bare git (`<workspace>/.source-lifecycle/git`),
// and a course item's git carries the course's whole history: measured on the
// office iMac, 95 workspaces held 17.2 GB of git, mostly the same objects. The
// pool holds each object once.
//
// HOW OBJECTS GET THERE. Alternates only let a git READ from the pool; a fetch
// into the workspace would still write new objects into the workspace. So the
// executor fetches from the server into the POOL, under refs namespaced by
// project, and then points the workspace's refs at those objects with a local
// fetch from the pool. That fetch copies nothing (the workspace already sees
// every object through its alternate); only refs move. What the build reads,
// refs and objects alike, is what it read before.
//
// THE POOL IS APPEND-ONLY. `gc.auto=0` and `gc.pruneExpire=never`: nothing here
// prunes, because an object the pool's own refs no longer name may still be
// named by a workspace's ref. Reclaiming a workspace (rule 1 of
// bin/reclaim-build-caches.mjs) deletes that project's pool refs, which makes
// its objects unreachable from the pool; it does not remove them. Removing
// unreachable objects needs a gc whose reachability is computed over the pool's
// refs AND every workspace's refs, which does not exist yet: that is this
// design's open limit.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { encodeRefComponent } from './source-git-store.mjs'

export const POOL_DIRNAME = '.git-pool'

export const poolDirOf = executorRoot => join(executorRoot, POOL_DIRNAME)
export const poolRefPrefix = project => `refs/pool/${encodeRefComponent(project)}`

/** Create the pool if absent, and pin the configuration that keeps it append-only. */
export async function ensurePool(poolDir, run) {
  if (!existsSync(join(poolDir, 'HEAD'))) {
    mkdirSync(poolDir, { recursive: true })
    await run('git', ['init', '--bare', '--quiet', poolDir])
  }
  await run('git', ['--git-dir', poolDir, 'config', 'gc.auto', '0'])
  await run('git', ['--git-dir', poolDir, 'config', 'gc.pruneExpire', 'never'])
}

/** Make `gitDir` read objects from the pool, keeping any alternate it already has. */
export function ensureAlternate(gitDir, poolDir) {
  const info = join(gitDir, 'objects', 'info')
  const file = join(info, 'alternates')
  const target = resolve(poolDir, 'objects')
  const existing = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  if (existing.includes(target)) return false
  mkdirSync(info, { recursive: true })
  writeFileSync(file, `${[...existing, target].join('\n')}\n`)
  return true
}

/**
 * Fetch a project's refs and one revision (by SHA: the revision being built
 * has no ref until it publishes) from `remote` into the pool, then point the
 * workspace's `refs/tlda/*` and `buildingRef` at them.
 */
export async function fetchThroughPool({ gitDir, poolDir, project, remote, revision, buildingRef, run, mark = () => {} }) {
  const prefix = poolRefPrefix(project)
  ensureAlternate(gitDir, poolDir)
  mark('refsFetchStart')
  await run('git', ['--git-dir', poolDir, 'fetch', '--quiet', remote, `+refs/tlda/*:${prefix}/tlda/*`])
  mark('refsFetchEnd')
  mark('revisionFetchStart')
  await run('git', ['--git-dir', poolDir, 'fetch', '--quiet', remote, `+${revision}:${prefix}/building`])
  mark('revisionFetchEnd')
  // Local, and object-free: the workspace already reads every object through
  // its alternate, so this moves refs only.
  await run('git', ['--git-dir', gitDir, 'fetch', '--quiet', '--no-write-fetch-head', poolDir,
    `+${prefix}/tlda/*:refs/tlda/*`, `+${prefix}/building:${buildingRef}`])
}

/** Delete a project's pool refs (its workspace was reclaimed). Objects stay; see the header. */
export async function dropPoolRefs(poolDir, project, run) {
  if (!existsSync(join(poolDir, 'HEAD'))) return 0
  const refs = (await run('git', ['--git-dir', poolDir, 'for-each-ref', '--format=%(refname)', `${poolRefPrefix(project)}/`]))
    .split('\n').filter(Boolean)
  for (const ref of refs) await run('git', ['--git-dir', poolDir, 'update-ref', '-d', ref])
  return refs.length
}

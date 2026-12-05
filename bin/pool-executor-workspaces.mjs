#!/usr/bin/env node
// One-time migration of executor workspace gits onto the shared object pool
// (server/lib/executor-object-pool.mjs).
//
//   node bin/pool-executor-workspaces.mjs --executor-cache <dir> [--project <name> ...] [--apply]
//
// Dry by default: lists each workspace git and its size. With --apply, one
// workspace at a time:
//   1. record its refs, and the content identity (`ls-tree -r` hash) of every
//      refs/tlda/source/* and refs/tlda/executor-building/* revision;
//   2. fetch every ref into the pool, under the project's pool refs, which
//      copies its objects there;
//   3. point its alternate at the pool, then `repack -a -d -l`, which drops
//      every object the pool now holds;
//   4. verify: `fsck --connectivity-only`, the same refs, the same trees.
// Each workspace is migrated under the same locks the executor's fetch takes
// (the workspace's `.executor-fetch.lock`, then the pool's), so a build
// arriving meanwhile waits rather than racing the repack.
// The first failure stops the run, naming the workspace and the check. Its
// objects are then in the pool and its alternate is set, so it still reads
// every object; nothing is removed from the pool.
import { createHash } from 'node:crypto'
import lockfile from 'proper-lockfile'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../server/lib/build-executor-run.mjs'
import { ensureAlternate, ensurePool, poolDirOf, poolRefPrefix } from '../server/lib/executor-object-pool.mjs'

const args = process.argv.slice(2)
const value = name => { const i = args.indexOf(`--${name}`); return i === -1 ? null : args[i + 1] }
const EXECUTOR = value('executor-cache')
const APPLY = args.includes('--apply')
const ONLY = args.flatMap((arg, i) => (arg === '--project' ? [args[i + 1]] : []))
if (!EXECUTOR) {
  console.error('usage: pool-executor-workspaces.mjs --executor-cache <dir> [--project <name> ...] [--apply]')
  process.exit(2)
}

const git = (gitDir, ...rest) => run('git', ['--git-dir', gitDir, ...rest])
const du = async path => Number((await run('du', ['-sk', path])).split(/\s+/)[0]) * 1024
const gb = bytes => (bytes / 1073741824).toFixed(2)

async function identity(gitDir) {
  const refs = (await git(gitDir, 'for-each-ref', '--format=%(refname) %(objectname)')).trim()
  const trees = {}
  for (const line of refs.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ')
    if (!/^refs\/tlda\/(?:source|executor-building)\//.test(ref)) continue
    trees[ref] = createHash('sha256').update(await git(gitDir, 'ls-tree', '-r', '--full-tree', sha)).digest('hex')
  }
  return { refs, trees }
}

// The executor's fetch lock (bin/build-executor.mjs, withFetchLock): same file, same options.
const lock = dir => lockfile.lock(join(dir, '.executor-fetch.lock'), {
  realpath: false, stale: 120000, update: 15000, retries: { retries: 80, minTimeout: 250, maxTimeout: 2000 },
})

const poolDir = poolDirOf(EXECUTOR)
const names = (ONLY.length ? ONLY : readdirSync(EXECUTOR).filter(name => !name.startsWith('.') && name !== 'rsync-instances'))
  .filter(name => existsSync(join(EXECUTOR, name, '.source-lifecycle', 'git', 'HEAD')))
console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}  executor-cache=${EXECUTOR}  pool=${poolDir}  workspaces=${names.length}`)
if (APPLY) { mkdirSync(poolDir, { recursive: true }); await ensurePool(poolDir, run) }

let saved = 0
for (const name of names) {
  const gitDir = join(EXECUTOR, name, '.source-lifecycle', 'git')
  const before = await du(gitDir)
  if (!APPLY) { console.log(`  ${name}  ${gb(before)} GB`); continue }
  const releaseWorkspace = await lock(join(EXECUTOR, name))
  const was = await identity(gitDir)
  const releasePool = await lock(poolDir)
  try { await git(poolDir, 'fetch', '--quiet', '--no-write-fetch-head', gitDir, `+refs/*:${poolRefPrefix(name)}/*`) } finally { await releasePool() }
  ensureAlternate(gitDir, poolDir)
  await git(gitDir, 'repack', '-a', '-d', '-l', '-q')
  const failure = async check => { console.error(`STOPPED at ${name}: ${check}. Its objects are in the pool and its alternate is set; nothing was removed from the pool.`); process.exit(1) }
  await git(gitDir, 'fsck', '--connectivity-only', '--no-progress').catch(error => failure(`fsck failed: ${error.message}`))
  const now = await identity(gitDir)
  if (now.refs !== was.refs) await failure('its refs changed')
  for (const [ref, hash] of Object.entries(was.trees)) if (now.trees[ref] !== hash) await failure(`the tree of ${ref} changed`)
  await releaseWorkspace()
  const after = await du(gitDir)
  saved += before - after
  console.log(`  ${name}  ${gb(before)} -> ${gb(after)} GB  (${Object.keys(was.trees).length} revisions verified, refs identical)`)
}
if (APPLY) console.log(`workspaces ${gb(saved)} GB smaller; pool ${gb(await du(poolDir))} GB`)

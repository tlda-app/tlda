#!/usr/bin/env node
// Reclaim the two build stores that grow without bound on a tlda box, by rule.
//
// Measured on the office iMac, 2026-10-21 02:30 EDT, with 20 GB free of 460:
//   executor-cache                 62 GB
//     per-project workspace caches ~35 GB  (one source tree per project)
//     .build-artifacts             25 GB  (every retained build of every root)
//   projects                      153 GB  (source-lifecycle 54, output 30, source 30,
//                                          shadow-repo 17, recordings 10)
//   tlda-config/fleet.db           34 GB
//
// The disk had filled on 9, 11 and 14 October, each time diagnosed and each
// time cleared of debris only, because nothing stated which of these could be
// removed. This states it, for the two the code already describes as caches:
//
//   1. A WORKSPACE under executor-cache is "a cache and must stay one"
//      (bin/build-executor.mjs); a missing one is a cold build, which is
//      correct and slower. A workspace nothing has touched for --idle-days, or
//      whose project no longer exists or is archived, is removed.
//   2. A RETAINED ARTIFACT (server/lib/build-artifacts.mjs) is one immutable
//      build of one root. Preview reads the SELECTED one, else the NEWEST
//      (server/lib/preview-integration.mjs). Every artifact that is neither
//      selected nor the newest is removed: compiled builds are cache, and an
//      evicted one is rebuilt when asked for. History renders from the shadow
//      repo, not from this store. An age window kept every save of a deck being
//      edited (one deck, 352 builds, 9.7 GB in one week, 2026-11-11).
//
// Nothing under projects/ is touched: source-lifecycle, output, shadow-repo
// and recordings need a rule of their own, and that rule is Skip's to set.
//
// Dry by default; --apply removes. Prints what each rule would take.
//
//   node bin/reclaim-build-caches.mjs --executor-cache <dir> --projects <dir> [--idle-days 7] [--apply]
//
// Rule 1 runs only with --projects. Without it, rule 2 runs alone, over every
// project in the store; --project <name> narrows rule 2 to that one project.
// The build worker runs rule 2 alone, detached, after each completed build
// (`server/lib/reclaim-after-build.mjs`), so a project that stops building is
// still evicted when any other builds; idle workspaces stay this manual run.
// The executor cache is the artifact store root wherever the worker ran, which
// on the server's own fork is its projects directory.
//
//   node bin/reclaim-build-caches.mjs --executor-cache <dir> [--project <name>] [--apply]
//
// Explicit orphan staging mode (never part of the after-build sweep):
//   --executor-cache <dir> --staging --executor-url <local URL> --server-url <URL>
// Keeps trees touched within six hours, and all staging while the executor or
// server reports live work. Checks local open files/cwds by PID/process group,
// then repeats ownership and tree identity/age checks before each removal.
// Missing observation refuses reclamation. Both services must expose the
// current health fields; no process-name or missing-field fallback is used.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { artifactStoreDir, slug, withArtifactSelectionLock } from '../server/lib/build-artifacts.mjs'
import { inspectStagingTree, observeStagingOwners, stagingHoldReason } from '../server/lib/reclaim-staging.mjs'
import { dropPoolRefs, poolDirOf } from '../server/lib/executor-object-pool.mjs'
import { run } from '../server/lib/build-executor-run.mjs'

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const APPLY = process.argv.includes('--apply')
const EXECUTOR = arg('executor-cache')
const PROJECTS = arg('projects')
const PROJECT = arg('project')
const IDLE_DAYS = Number(arg('idle-days', 7))
const STAGING = process.argv.includes('--staging')
const EXECUTOR_URL = arg('executor-url')
const SERVER_URL = arg('server-url')
if (!EXECUTOR || (PROJECTS && PROJECT) || (STAGING && (PROJECTS || PROJECT || !EXECUTOR_URL || !SERVER_URL))) {
  console.error('usage: reclaim-build-caches.mjs --executor-cache <dir> [--projects <dir> [--idle-days 7] | --project <name>] [--apply]')
  console.error('staging only: --executor-cache <dir> --staging --executor-url <local URL> --server-url <server URL> [--apply] [--list]')
  process.exit(2)
}
if (PROJECTS && existsSync(EXECUTOR) && existsSync(PROJECTS)) {
  const realExec = realpathSync(EXECUTOR)
  const realProj = realpathSync(PROJECTS)
  if (realExec === realProj || realExec.startsWith(realProj + sep) || realProj.startsWith(realExec + sep)) {
    console.error(`refusing workspace reclaim: --executor-cache (${realExec}) and --projects (${realProj}) overlap`)
    process.exit(2)
  }
}
// Said by the reclaim itself, because the worker that starts it has usually
// exited by the time it finishes: a failure carries its project and code into
// the same log as its removals.
process.on('exit', code => {
  if (code) console.error(`[reclaim] ${PROJECT || 'every project'}: exited with code ${code}`)
})
const now = Date.now()
const idleCutoff = now - IDLE_DAYS * 86400000

function sizeOf(dir) {
  let total = 0
  const walk = (path) => {
    let entries
    try { entries = readdirSync(path, { withFileTypes: true }) } catch { return /* unreadable: counts as empty */ }
    for (const entry of entries) {
      const full = join(path, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else { try { total += statSync(full).size } catch { /* vanished mid-walk: counts as zero */ } }
    }
  }
  walk(dir)
  return total
}
function newestMtime(dir) {
  let newest = 0
  const walk = (path) => {
    let entries
    try { entries = readdirSync(path, { withFileTypes: true }) } catch { return /* unreadable: no newer mtime known */ }
    for (const entry of entries) {
      const full = join(path, entry.name)
      try {
        const st = statSync(full)
        if (st.mtimeMs > newest) newest = st.mtimeMs
        if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full)
      } catch { /* vanished mid-walk: contributes no mtime */ }
    }
  }
  walk(dir)
  return newest
}
const gb = bytes => (bytes / 1073741824).toFixed(1)
const removals = []
const plan = (rule, path, bytes, why, project = null) => removals.push({ rule, path, bytes, why, project })
const notes = []
// Every retained build judged by rule 2 and how many the rule kept, so a run
// that removes nothing says what it kept rather than only that it removed 0.
const judged = { builds: 0, kept: 0 }

// Rule 1: workspace caches. Only with --projects, which says which exist.
// `cacheFromInstance` writes top-level cached items (`output`, `build-cache`,
// `.biber-par-cache`, `.executor-seed.json`) without creating `source/` unless
// the build produced `source/_freeze`, `source/.quarto`, or knitr `_cache`, so
// recognize any workspace marker while skipping `rsync-instances` and non-cache
// directories such as `profiles`.
const projectExists = name => existsSync(join(PROJECTS, name, 'project.json'))
// An archived (completed) project keeps its record but builds no more; its
// workspace is a cache it will rebuild cold if it is ever reopened for editing.
const projectArchived = name => {
  try { return JSON.parse(readFileSync(join(PROJECTS, name, 'project.json'), 'utf8'))?.archived === true }
  catch { return false }
}
const isWorkspaceCache = dir =>
  existsSync(join(dir, 'source'))
  || existsSync(join(dir, '.executor-seed.json'))
  || existsSync(join(dir, 'project.json'))
  || existsSync(join(dir, '.source-lifecycle'))
for (const name of PROJECTS && !STAGING ? readdirSync(EXECUTOR) : []) {
  if (name.startsWith('.') || name === 'rsync-instances') continue
  const dir = join(EXECUTOR, name)
  let st
  try { st = lstatSync(dir) } catch { continue /* vanished since listing: nothing to reclaim */ }
  if (!st.isDirectory() || !isWorkspaceCache(dir)) continue
  if (!projectExists(name)) { plan('workspace', dir, sizeOf(dir), 'project no longer exists'); continue }
  if (projectArchived(name)) { plan('workspace', dir, sizeOf(dir), 'project is archived'); continue }
  const touched = newestMtime(dir)
  if (touched < idleCutoff) plan('workspace', dir, sizeOf(dir), `idle ${Math.floor((now - touched) / 86400000)} days`)
}

// Rule 2: retained artifacts that are neither selected, nor newest, nor recent.
//
// What reads a project's store: preview, the link phase and course publication
// take a root's selection, else its newest build that still has output
// (`readIntegrationArtifact`, `listArtifacts`). A selection may name another
// branch's bytes (`fromBranch`, written by `referenceArtifactOnBranch`), so
// every selection on every branch of the project is read before anything on
// any branch is judged. Selections never cross projects: a book links each
// item from that item's own store.
const artifacts = join(EXECUTOR, '.build-artifacts')
const projectDirs = !existsSync(artifacts) ? []
  : PROJECT ? [artifactStoreDir(PROJECT, EXECUTOR)].filter(dir => {
    // Followed only as a real directory: a symlink here would aim every
    // removal below at whatever it points to.
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (st && !st.isDirectory()) notes.push(`  skipping ${dir}: not a real directory (${st.isSymbolicLink() ? 'a symlink' : 'a file'})`)
    return !!st?.isDirectory()
  })
  : safeDirs(artifacts).map(project => join(artifacts, project))
for (const projectDir of STAGING ? [] : projectDirs) {
  const project = projectDir.slice(artifacts.length + 1)
  for (const build of removableBuilds(projectDir, notes, judged)) {
    plan('artifact', build.dir, sizeOf(build.dir), build.why, project)
  }
}

// Explicit mode only: do not broaden the automatic selected/newest reclaim.
// Fresh instances always get new names. No new job can adopt an old tree
// between the ownership check and removal; activity/identity is rechecked too.
const ownershipOptions = { executorRoot: EXECUTOR, executorUrl: EXECUTOR_URL, serverUrl: SERVER_URL }
if (STAGING) {
  const observed = await observeStagingOwners(ownershipOptions)
  const candidates = []
  const instances = join(EXECUTOR, 'rsync-instances')
  if (existsSync(instances)) for (const name of dirs(instances)) candidates.push(join(instances, name))
  for (const projectDir of projectDirs) {
    for (const branch of dirs(projectDir)) for (const root of dirs(join(projectDir, branch))) {
      const rootDir = join(projectDir, branch, root)
      for (const name of dirs(rootDir)) {
        if (/\.incoming-[A-Za-z0-9]+$/.test(name)) candidates.push(join(rootDir, name))
      }
    }
  }
  for (const dir of candidates) {
    try {
      // Readers only serve completed artifact output; an unexpected completed
      // tree is outside this mode even if its name resembles staging.
      if (dir.startsWith(artifacts + sep) && (existsSync(join(dir, 'output')) || existsSync(join(dir, 'provenance.json')))) {
        notes.push(`  keeping ${dir}: completed artifact layout`)
        continue
      }
      const tree = inspectStagingTree(dir)
      const held = stagingHoldReason(dir, tree, observed)
      if (held) notes.push(`  keeping ${dir}: ${held} (observed ${observed.observedAt})`)
      else {
        plan('staging', dir, tree.bytes, `older than six hours, no live owner or publication (observed ${observed.observedAt})`)
        removals.at(-1).tree = tree
      }
    } catch (error) { notes.push(`  keeping ${dir}: ${error.message}`) }
  }
}

// The rule itself, run at planning and again under the selection lock just
// before each removal, so a selection written in between is honoured.
function removableBuilds(projectDir, notes = [], counts = null) {
  const project = projectDir.slice(artifacts.length + 1)
  try {
    return judgeProject(projectDir, project, notes, counts)
  } catch (error) {
    // A directory that could not be listed may hold a selection, so a
    // project read incompletely has nothing removed.
    notes.push(`  removing nothing of ${project}: ${error.message}`)
    return []
  }
}

function judgeProject(projectDir, project, notes, counts) {
  // `<held-on branch slug>/<root slug>` -> build ids some selection names.
  const selectedHere = new Map()
  // Roots with a selection that exists and cannot be read. What it selects is
  // unknown, so nothing of that root is removed on any branch.
  const unreadable = new Set()
  for (const branch of dirs(projectDir)) {
    for (const root of dirs(join(projectDir, branch))) {
      const path = join(projectDir, branch, root, 'selected.json')
      if (!existsSync(path)) continue
      let selection = null
      try { selection = JSON.parse(readFileSync(path, 'utf8')) } catch { /* recorded as unreadable just below */ }
      if (!selection?.buildId) {
        unreadable.add(root)
        notes.push(`  keeping every build of ${project} ${root}: the selection at ${path} is unreadable or names no build`)
        continue
      }
      const heldOn = selection.fromBranch ? slug(selection.fromBranch) : branch
      const key = `${heldOn}/${root}`
      if (!selectedHere.has(key)) selectedHere.set(key, new Set())
      selectedHere.get(key).add(selection.buildId)
    }
  }
  const removable = []
  for (const branch of dirs(projectDir)) {
    const branchDir = join(projectDir, branch)
    for (const root of dirs(branchDir)) {
      if (unreadable.has(root)) continue
      const rootDir = join(branchDir, root)
      const selected = selectedHere.get(`${branch}/${root}`) || new Set()
      const builds = []
      for (const buildId of dirs(rootDir)) {
        const dir = join(rootDir, buildId)
        // An age comes only from the build's own provenance. One that cannot be
        // read, or does not parse, is a build of unknown age, and it stays.
        let retainedAt = NaN
        try { retainedAt = Date.parse(JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8')).retainedAt) } catch { /* left NaN: kept below */ }
        if (!Number.isFinite(retainedAt)) {
          notes.push(`  keeping ${dir}: no readable retention time in its provenance${buildId.includes('.incoming-') ? ' (a retain in flight, or one that never finished)' : ''}`)
          continue
        }
        builds.push({ buildId, dir, retainedAt, hasOutput: existsSync(join(dir, 'output')) })
      }
      if (counts) counts.builds += builds.length
      // The newest a reader would fall back to, so one with output.
      const newest = builds.filter(build => build.hasOutput).sort((a, b) => b.retainedAt - a.retainedAt)[0]?.buildId || null
      for (const build of builds) {
        if (selected.has(build.buildId)) continue
        if (build.buildId === newest) continue
        removable.push({ ...build, why: `${project} ${root}: not selected (${[...selected].join(', ') || 'none'}), not newest (${newest || 'none'}), ${Math.floor((now - build.retainedAt) / 86400000)} days old` })
      }
    }
  }
  return removable
}
// Every subdirectory, or a thrown error naming the one that could not be read.
function dirs(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) }
  catch (error) { throw new Error(`could not list ${dir}: ${error.code || error.message}`) }
}
function safeDirs(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) } catch { return [] /* unreadable: no children */ }
}

const byRule = {}
for (const r of removals) {
  byRule[r.rule] = byRule[r.rule] || { count: 0, bytes: 0 }
  byRule[r.rule].count++
  byRule[r.rule].bytes += r.bytes
}
console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}  executor-cache=${EXECUTOR}  ${STAGING ? 'orphan staging only' : PROJECTS ? `projects=${PROJECTS}  idle-days=${IDLE_DAYS}` : `artifacts of ${PROJECT ? `project=${PROJECT}` : 'every project'}`}`)
for (const note of notes) console.log(note)
if (projectDirs.length && !STAGING) {
  judged.kept = judged.builds - removals.filter(r => r.rule === 'artifact').length
  console.log(`  artifacts  ${judged.builds} builds with a retention time in ${projectDirs.length} project(s); the rule keeps ${judged.kept} (selected, or newest with output)`)
}
for (const [rule, { count, bytes }] of Object.entries(byRule)) console.log(`  ${rule.padEnd(10)} ${String(count).padStart(5)} dirs  ${gb(bytes).padStart(7)} GB`)
console.log(`  total      ${String(removals.length).padStart(5)} dirs  ${gb(removals.reduce((s, r) => s + r.bytes, 0)).padStart(7)} GB`)
if (process.argv.includes('--list')) for (const r of removals) console.log(`  - [${r.rule}] ${r.path}  ${gb(r.bytes)} GB  (${r.why})`)
if (APPLY) {
  let freed = 0
  let removed = 0
  for (const r of removals) {
    try {
      if (r.rule === 'staging') {
        const observed = await observeStagingOwners(ownershipOptions)
        const tree = inspectStagingTree(r.path)
        const held = stagingHoldReason(r.path, tree, observed)
        if (held || tree.dev !== r.tree.dev || tree.ino !== r.tree.ino || tree.newest !== r.tree.newest) {
          console.log(`  kept ${r.path}: ${held || 'tree changed since the scan'} (observed ${observed.observedAt})`)
          continue
        }
      }
      const went = r.rule === 'artifact'
        ? await withArtifactSelectionLock(r.project, EXECUTOR, () => {
          // Under the lock every selector takes: still removable by the rule
          // as it reads now, or left alone.
          if (!removableBuilds(join(artifacts, r.project)).some(build => build.dir === r.path)) {
            console.log(`  kept ${r.path}: selected or newest since the scan`)
            return false
          }
          return removeContained(artifacts, r.path)
        })
        : removeContained(EXECUTOR, r.path)
      if (went) { freed += r.bytes; removed++ }
      // A reclaimed workspace's project no longer holds refs in the shared
      // object pool. Its objects stay until a computed gc exists (see
      // server/lib/executor-object-pool.mjs).
      if (went && r.rule === 'workspace') {
        const dropped = await dropPoolRefs(poolDirOf(EXECUTOR), basename(r.path), run)
        if (dropped) console.log(`  dropped ${dropped} pool ref(s) of ${basename(r.path)}`)
      }
    } catch (error) {
      // One failed removal must not stop the rest; it is reported, the summary
      // counts only what went, and the run exits non-zero.
      console.error(`  FAILED ${r.path}: ${error.message}`)
      process.exitCode = 1
    }
  }
  console.log(`removed ${removed} dirs, ${gb(freed)} GB`)
}

// Removes `path` only when every component below `root` is a real directory
// and its real path is still inside the root's: a symlink anywhere on the way
// would aim the recursive removal outside the store.
function removeContained(root, path) {
  const rest = relative(root, path)
  if (!rest || rest.startsWith('..') || isAbsolute(rest)) throw new Error(`refusing ${path}: not inside ${root}`)
  let at = root
  for (const part of rest.split(sep)) {
    at = join(at, part)
    const st = lstatSync(at, { throwIfNoEntry: false })
    if (!st) return false
    if (!st.isDirectory()) throw new Error(`refusing ${path}: ${at} is ${st.isSymbolicLink() ? 'a symlink' : 'not a directory'}`)
  }
  const real = realpathSync(path)
  const realRoot = realpathSync(root)
  if (!real.startsWith(realRoot + sep)) throw new Error(`refusing ${path}: it resolves to ${real}, outside ${realRoot}`)
  rmSync(path, { recursive: true, force: true })
  return true
}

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
//      whose project no longer exists, is removed.
//   2. A RETAINED ARTIFACT (server/lib/build-artifacts.mjs) is one immutable
//      build of one root. Preview reads the SELECTED one, else the NEWEST
//      (server/lib/preview-integration.mjs). Every artifact that is not
//      selected, not the newest, and older than --keep-days is removed.
//      Rebuilding a pruned revision costs one render; keeping every build
//      cost the disk.
//
// Nothing under projects/ is touched: source-lifecycle, output, shadow-repo
// and recordings need a rule of their own, and that rule is Skip's to set.
//
// Dry by default; --apply removes. Prints what each rule would take.
//
//   node bin/reclaim-build-caches.mjs --executor-cache <dir> --projects <dir> [--idle-days 7] [--keep-days 7] [--apply]
//
// Rule 1 runs only with --projects. Without it, rule 2 runs alone, over every
// project in the store; --project <name> narrows rule 2 to that one project.
// The build worker runs rule 2 alone, detached, after each completed build
// (`server/lib/reclaim-after-build.mjs`), so a project that stops building is
// still evicted when any other builds; idle workspaces stay this manual run.
// The executor cache is the artifact store root wherever the worker ran, which
// on the server's own fork is its projects directory.
//
//   node bin/reclaim-build-caches.mjs --executor-cache <dir> [--project <name>] [--keep-days 7] [--apply]

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { artifactStoreDir, slug, withArtifactSelectionLock } from '../server/lib/build-artifacts.mjs'

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const APPLY = process.argv.includes('--apply')
const EXECUTOR = arg('executor-cache')
const PROJECTS = arg('projects')
const PROJECT = arg('project')
const IDLE_DAYS = Number(arg('idle-days', 7))
const KEEP_DAYS = Number(arg('keep-days', 7))
if (!EXECUTOR || (PROJECTS && PROJECT)) {
  console.error('usage: reclaim-build-caches.mjs --executor-cache <dir> [--projects <dir> [--idle-days 7] | --project <name>] [--keep-days 7] [--apply]')
  process.exit(2)
}
// Said by the reclaim itself, because the worker that starts it has usually
// exited by the time it finishes: a failure carries its project and code into
// the same log as its removals.
process.on('exit', code => {
  if (code) console.error(`[reclaim] ${PROJECT || 'every project'}: exited with code ${code}`)
})
const now = Date.now()
const idleCutoff = now - IDLE_DAYS * 86400000
const keepCutoff = now - KEEP_DAYS * 86400000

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
const projectExists = name => existsSync(join(PROJECTS, name, 'project.json'))
for (const name of PROJECTS ? readdirSync(EXECUTOR) : []) {
  if (name.startsWith('.')) continue
  const dir = join(EXECUTOR, name)
  let st
  try { st = statSync(dir) } catch { continue /* vanished since listing: nothing to reclaim */ }
  if (!st.isDirectory() || !existsSync(join(dir, 'source'))) continue
  if (!projectExists(name)) { plan('workspace', dir, sizeOf(dir), 'project no longer exists'); continue }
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
for (const projectDir of projectDirs) {
  const project = projectDir.slice(artifacts.length + 1)
  for (const build of removableBuilds(projectDir, notes, judged)) {
    plan('artifact', build.dir, sizeOf(build.dir), build.why, project)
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
        if (build.retainedAt >= keepCutoff) continue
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
console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}  executor-cache=${EXECUTOR}  ${PROJECTS ? `projects=${PROJECTS}  idle-days=${IDLE_DAYS}` : `artifacts of ${PROJECT ? `project=${PROJECT}` : 'every project'}`}  keep-days=${KEEP_DAYS}`)
for (const note of notes) console.log(note)
if (projectDirs.length) {
  judged.kept = judged.builds - removals.filter(r => r.rule === 'artifact').length
  console.log(`  artifacts  ${judged.builds} builds with a retention time in ${projectDirs.length} project(s); the rule keeps ${judged.kept} (selected, newest with output, or under ${KEEP_DAYS} days)`)
}
for (const [rule, { count, bytes }] of Object.entries(byRule)) console.log(`  ${rule.padEnd(10)} ${String(count).padStart(5)} dirs  ${gb(bytes).padStart(7)} GB`)
console.log(`  total      ${String(removals.length).padStart(5)} dirs  ${gb(removals.reduce((s, r) => s + r.bytes, 0)).padStart(7)} GB`)
if (process.argv.includes('--list')) for (const r of removals) console.log(`  - [${r.rule}] ${r.path}  ${gb(r.bytes)} GB  (${r.why})`)
if (APPLY) {
  let freed = 0
  let removed = 0
  for (const r of removals) {
    try {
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

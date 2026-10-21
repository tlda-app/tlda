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

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}
const APPLY = process.argv.includes('--apply')
const EXECUTOR = arg('executor-cache')
const PROJECTS = arg('projects')
const IDLE_DAYS = Number(arg('idle-days', 7))
const KEEP_DAYS = Number(arg('keep-days', 7))
if (!EXECUTOR || !PROJECTS) {
  console.error('usage: reclaim-build-caches.mjs --executor-cache <dir> --projects <dir> [--idle-days 7] [--keep-days 7] [--apply]')
  process.exit(2)
}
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
const plan = (rule, path, bytes, why) => removals.push({ rule, path, bytes, why })

// Rule 1: workspace caches.
const projectExists = name => existsSync(join(PROJECTS, name, 'project.json'))
for (const name of readdirSync(EXECUTOR)) {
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
const artifacts = join(EXECUTOR, '.build-artifacts')
if (existsSync(artifacts)) {
  for (const project of readdirSync(artifacts)) {
    const projectDir = join(artifacts, project)
    for (const branch of safeDirs(projectDir)) {
      const branchDir = join(projectDir, branch)
      for (const root of safeDirs(branchDir)) {
        const rootDir = join(branchDir, root)
        let selected = null
        try { selected = JSON.parse(readFileSync(join(rootDir, 'selected.json'), 'utf8')).buildId || null } catch { /* no selection file: nothing is selected */ }
        const builds = []
        for (const buildId of safeDirs(rootDir)) {
          const dir = join(rootDir, buildId)
          let retainedAt = null
          try { retainedAt = JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8')).retainedAt || null } catch { /* no provenance: fall back to the directory mtime below */ }
          builds.push({ buildId, dir, retainedAt: retainedAt ? Date.parse(retainedAt) : statSync(dir).mtimeMs })
        }
        if (!builds.length) continue
        builds.sort((a, b) => b.retainedAt - a.retainedAt)
        const newest = builds[0].buildId
        for (const build of builds) {
          if (build.buildId === selected) continue
          if (build.buildId === newest) continue
          if (build.retainedAt >= keepCutoff) continue
          plan('artifact', build.dir, sizeOf(build.dir), `${project} ${root}: not selected (${selected || 'none'}), not newest (${newest}), ${Math.floor((now - build.retainedAt) / 86400000)} days old`)
        }
      }
    }
  }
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
console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}  executor-cache=${EXECUTOR}  projects=${PROJECTS}  idle-days=${IDLE_DAYS}  keep-days=${KEEP_DAYS}`)
for (const [rule, { count, bytes }] of Object.entries(byRule)) console.log(`  ${rule.padEnd(10)} ${String(count).padStart(5)} dirs  ${gb(bytes).padStart(7)} GB`)
console.log(`  total      ${String(removals.length).padStart(5)} dirs  ${gb(removals.reduce((s, r) => s + r.bytes, 0)).padStart(7)} GB`)
if (process.argv.includes('--list')) for (const r of removals) console.log(`  - [${r.rule}] ${r.path}  ${gb(r.bytes)} GB  (${r.why})`)
if (APPLY) {
  let freed = 0
  for (const r of removals) {
    try { rmSync(r.path, { recursive: true, force: true }); freed += r.bytes }
    catch (error) { console.error(`  FAILED ${r.path}: ${error.message}`) /* one failed removal must not stop the rest; it is reported and the summary counts only what went */ }
  }
  console.log(`removed ${removals.length} dirs, ${gb(freed)} GB`)
}

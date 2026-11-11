#!/usr/bin/env node
// Sweep superseded build asset trees under <projects>/*/output/_assets.
//
// The server drops a superseded tree 24 h after it is first found unserved,
// but only on that project's NEXT publish (server/lib/build-dispatch.mjs,
// planLiveAssetTrees), so a project that stops building keeps every old tree
// forever. On 2026-11-10 the iMac held 1,883 such trees, 29 GB, one chapter
// alone carrying 210 trees back to mid-October, and the disk ran out.
//
// This applies the same test across every project at once, with a stricter
// age floor: a tree is removed only when (1) output/page-info.json names a
// time-keyed build id on every page and does not name this tree, and (2) the
// tree's own build time, read from its id, is older than --min-age-hours
// (default 48). Trees newer than that are left to the server's own rule.
//
// Usage:
//   node bin/sweep-superseded-assets.mjs <projectsDir> [--apply] [--min-age-hours 48]
//
// Without --apply it is a dry run that prints what would go. Exit 0 either way.
import { readdirSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const projectsDir = args.find(a => !a.startsWith('--'))
const APPLY = args.includes('--apply')
const minAgeIdx = args.indexOf('--min-age-hours')
const MIN_AGE_MS = (minAgeIdx >= 0 ? Number(args[minAgeIdx + 1]) : 48) * 3600 * 1000
if (!projectsDir || !Number.isFinite(MIN_AGE_MS)) {
  console.error('usage: sweep-superseded-assets.mjs <projectsDir> [--apply] [--min-age-hours N]')
  process.exit(2)
}

const EARLIEST = Date.parse('2020-01-01T00:00:00Z')
const buildIdTime = id => {
  const m = /^([0-9a-z]+)-[0-9a-z]+$/.exec(id)
  const t = m ? parseInt(m[1], 36) : NaN
  return Number.isFinite(t) && t >= EARLIEST ? t : null
}
function pageBuildIds(output) {
  try {
    const pages = JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
    if (!Array.isArray(pages) || !pages.length) return null
    const ids = pages.map(p => p?.build?.buildId)
    if (!ids.every(id => typeof id === 'string' && buildIdTime(id) !== null)) return null
    return new Set(ids)
  } catch { return null }
}
const duKB = p => { try { return Number(execFileSync('du', ['-sk', p]).toString().split('\t')[0]) } catch { return 0 } }

const now = Date.now()
let totalKB = 0, totalTrees = 0, skippedProjects = 0
for (const project of readdirSync(projectsDir)) {
  const output = join(projectsDir, project, 'output')
  const assets = join(output, '_assets')
  if (!existsSync(assets)) continue
  const served = pageBuildIds(output)
  if (!served) { skippedProjects++; continue }
  const newestServed = Math.max(...[...served].map(buildIdTime))
  let projKB = 0, projTrees = 0
  for (const entry of readdirSync(assets)) {
    const t = buildIdTime(entry)
    if (t === null) continue
    if (served.has(entry)) continue
    if (t > newestServed) continue // a concurrent publish, always carried
    if (now - t < MIN_AGE_MS) continue // recent: left to the server's 24 h rule
    const p = join(assets, entry)
    if (!statSync(p).isDirectory()) continue
    const kb = duKB(p)
    projKB += kb; projTrees++
    if (APPLY) rmSync(p, { recursive: true, force: true })
  }
  if (projTrees) console.log(`${APPLY ? 'removed' : 'would remove'} ${projTrees} trees, ${(projKB / 1048576).toFixed(2)} GB  ${project}`)
  totalKB += projKB; totalTrees += projTrees
}
console.log(`${APPLY ? 'REMOVED' : 'DRY RUN'}: ${totalTrees} trees, ${(totalKB / 1048576).toFixed(2)} GB; ${skippedProjects} projects skipped (page-info not fully time-keyed)`)

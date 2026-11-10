import { readFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

// Build ids are `<Date.now() base36>-<n>`. A name that parses as base36 but
// reads as a time before any build was made (`build-legacy`) is not one.
const EARLIEST_BUILD_ID_MS = Date.parse('2020-01-01T00:00:00Z')
export const buildIdTime = id => {
  const match = /^([0-9a-z]+)-[0-9a-z]+$/.exec(id)
  const time = match ? parseInt(match[1], 36) : NaN
  return Number.isFinite(time) && time >= EARLIEST_BUILD_ID_MS ? time : null
}

// Null unless EVERY page names a build id in the time-keyed form: a page with
// no id, or an id whose age cannot be read, means the tree it loads from
// cannot be told apart from a superseded one, so nothing may be dropped.
export function pageBuildIds(output) {
  try {
    const pages = JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
    if (!Array.isArray(pages) || !pages.length) return null
    const ids = pages.map(page => page?.build?.buildId)
    if (!ids.every(id => typeof id === 'string' && buildIdTime(id) !== null)) return null
    return new Set(ids)
  } catch {
    return null
  }
}

// A publish drops a superseded `_assets/<buildId>` tree a day after it is
// first found unserved, but only on that project's NEXT publish, so a project
// that stops building keeps every tree it ever had. On 2026-11-10 the iMac held
// 1,883 such trees, 29 GB, and its disk ran out. This applies the same test to
// every project on a timer, with a longer age floor: a tree goes only when the
// live page-info names a time-keyed build on every page and not this one, it
// is no newer than the newest served build, and its own build time is older
// than `minAgeMs`.
//
// `serialize(project, operation)` must be the publication lock, so a removal
// never interleaves with a publish moving `_assets`.
export async function sweepSupersededAssets(projectsDir, { serialize, minAgeMs = 48 * 3600 * 1000, apply = true, now = Date.now() } = {}) {
  const removed = []
  let skippedProjects = 0
  let entries
  try { entries = await readdir(projectsDir) } catch { return { removed, skippedProjects } }
  for (const project of entries) {
    if (project.startsWith('.')) continue
    const sweepProject = async () => {
      const output = join(projectsDir, project, 'output')
      const assets = join(output, '_assets')
      let trees
      try { trees = await readdir(assets) } catch { return }
      const served = pageBuildIds(output)
      if (!served) { skippedProjects += 1; return }
      const newestServed = Math.max(...[...served].map(buildIdTime))
      for (const entry of trees) {
        const built = buildIdTime(entry)
        if (built === null || served.has(entry)) continue
        if (built > newestServed) continue // a concurrent publish, always carried
        if (now - built < minAgeMs) continue
        const tree = join(assets, entry)
        if (!(await stat(tree).catch(() => null))?.isDirectory()) continue
        if (apply) await rm(tree, { recursive: true, force: true })
        removed.push(`${project}/${entry}`)
      }
    }
    await (serialize ? serialize(project, sweepProject) : sweepProject())
  }
  return { removed, skippedProjects }
}

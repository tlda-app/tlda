import { readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, isAbsolute, sep } from 'node:path'
import { recordedSvgPages } from '../../shared/recorded-svg-page.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const unavailable = message => Object.assign(new Error(message), { status: 404 })
function inside(root, path) {
  const within = relative(root, path)
  return !!within && within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within)
}

/** Read only an existing saved-shadow-version SVG cache. Never generate it. */
export async function retainedRecordingSvg({ filesRoot, documentKey, recording, shapeId, version, interval = null }) {
  if (recording?.doc !== documentKey || !/^[a-f0-9]{7,40}$/i.test(version || '')) throw unavailable('The saved SVG page has no matching recording document/version.')
  const identities = recordedSvgPages(recording, shapeId, interval).filter(page => page.shapeId === shapeId
    && page.version === version)
  if (!identities.length) throw unavailable('This SVG page/version is not present in the readable saved recording.')
  const unique = [...new Map(identities.map(page => [JSON.stringify([page.shapeId, page.pageIndex, page.version]), page])).values()]
  if (unique.length !== 1) throw unavailable('The saved SVG page/version does not select one retained rendering identity.')
  const identity = unique[0]
  try {
    const root = await realpath(filesRoot)
    const project = await realpath(resolveContainedPath(root, documentKey))
    const history = await realpath(join(project, 'history'))
    const cache = await realpath(join(history, `shadow-${identity.version.slice(0, 7)}`))
    if (!inside(root, project) || !inside(project, history) || !inside(history, cache)) throw unavailable('The retained SVG cache is outside its recording project history.')
    const pages = (await readdir(cache)).flatMap(file => {
      const named = file.match(/^(.+)-page-([1-9]\d*)\.svg$/)
      return named && !file.includes('\\') ? [{ file, target: named[1], index: Number(named[2]) - 1 }] : []
    })
    const targets = new Set(pages.map(page => page.target))
    const candidates = pages.filter(page => shapeId === `shape:${documentKey}-${page.target}-page-${page.index}`
      || (targets.size === 1 && shapeId === `shape:${documentKey}-page-${identity.pageIndex}` && page.index === identity.pageIndex))
    if (candidates.length !== 1) throw unavailable(`The saved SVG page ${identity.pageIndex + 1} at ${identity.version} has ${candidates.length ? 'ambiguous' : 'no'} retained version-bound page mapping.`)
    const file = candidates[0].file
    const path = await realpath(join(cache, file))
    // Writing may deduplicate identical old pages with links to another cache
    // version. They remain inside this project's history, never current output.
    if (!inside(history, path) || !path.endsWith('.svg') || !(await stat(path)).isFile()) throw unavailable('The retained SVG page is outside its recording project history.')
    return { path, file }
  } catch (error) {
    if (error.code === 'ENOENT') throw unavailable(`The retained SVG cache for page ${identity.pageIndex + 1} at ${identity.version} is missing.`)
    throw error
  }
}

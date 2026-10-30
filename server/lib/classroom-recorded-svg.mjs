import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, relative, isAbsolute, sep, basename } from 'node:path'
import { slug } from '../../shared/build-artifact-slug.mjs'
import { recordedSvgPages } from '../../shared/recorded-svg-page.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const unavailable = message => Object.assign(new Error(message), { status: 404 })
const json = async file => JSON.parse(await readFile(file, 'utf8'))
async function directories(root) {
  try { return (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

/** Read an existing immutable build. No source lookup, build or latest fallback. */
export async function retainedRecordingSvg({ filesRoot, documentKey, recording, shapeId, version, interval = null }) {
  if (recording?.doc !== documentKey || !/^[a-f0-9]{7,40}$/i.test(version || '')) throw unavailable('The saved SVG page has no matching recording document/version.')
  const identities = recordedSvgPages(recording, shapeId, interval).filter(page => page.shapeId === shapeId
    && page.version === version)
  if (!identities.length) throw unavailable('This SVG page/version is not present in the readable saved recording.')
  const unique = [...new Map(identities.map(page => [JSON.stringify(page), page])).values()]
  if (unique.length !== 1) throw unavailable('The saved SVG page/version does not select one retained rendering identity.')
  const identity = unique[0]
  // A shadow comparison hash does not identify a retained build's source
  // revision. Nor does an old sentinel without sourceRevision. Do not guess.
  if (!/^[a-f0-9]{40}$/i.test(identity.sourceRevision || '')) throw unavailable(`The saved SVG page ${identity.pageIndex + 1} at ${identity.version} has no retained-build provenance mapping.`)
  const store = resolveContainedPath(filesRoot, join('.build-artifacts', slug(documentKey)))
  const candidates = []
  for (const branch of await directories(store)) for (const root of await directories(branch)) for (const build of await directories(root)) {
    let provenance
    try { provenance = await json(join(build, 'provenance.json')) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (provenance.project !== documentKey || provenance.sourceRevision !== identity.sourceRevision) continue
    if (!provenance.root || !provenance.buildId || join(root, slug(provenance.buildId)) !== build || join(branch, slug(provenance.root)) !== root) continue
    const output = resolveContainedPath(build, 'output')
    let pages
    try { pages = await json(join(output, 'page-info.json')) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    // Scrolling HTML roots do not take a slot in the SVG loader's global
    // pageIndex. Match only actual SVG entries in the retained page list.
    if (!Array.isArray(pages) || !pages.some(page => /\.svg$/i.test(page?.file || ''))) continue
    const svgPages = pages.filter(page => /\.svg$/i.test(page?.file || ''))
    const targets = new Set(svgPages.map(page => basename(page.file).match(/^(.+)-page-\d+\.svg$/)?.[1]).filter(Boolean))
    for (const page of svgPages) {
      const named = basename(page.file).match(/^(.+)-page-(\d+)\.svg$/)
      if (!named || Number(named[2]) < 1) continue
      // Match the saved IDs made by createSvgDocumentLayout against actual
      // version-bound filenames. Never construct a filename from today's
      // project, target ordering or page count. Multi-target IDs retain their
      // target and local index; the old single-target ID retains its index.
      const multi = `shape:${documentKey}-${named[1]}-page-${Number(named[2]) - 1}`
      const single = `shape:${documentKey}-page-${identity.pageIndex}`
      if (shapeId === multi || (targets.size === 1 && shapeId === single && Number(named[2]) === identity.pageIndex + 1))
        candidates.push({ output, file: page.file })
    }
  }
  if (candidates.length !== 1) throw unavailable(`The saved SVG page ${identity.pageIndex + 1} at ${identity.version} has ${candidates.length ? 'ambiguous' : 'no'} retained version-bound page mapping.`)
  const candidate = candidates[0]
  if (isAbsolute(candidate.file) || candidate.file.includes('\\') || candidate.file.split('/').some(part => !part || part === '.' || part === '..')) throw unavailable('The saved SVG page index has no safe filename in its retained rendering list.')
  try {
    const output = await realpath(candidate.output)
    const path = await realpath(join(output, candidate.file))
    const within = relative(output, path)
    if (!within || within.startsWith(`..${sep}`) || within === '..' || isAbsolute(within) || !(await stat(path)).isFile()) throw unavailable('The retained SVG page is outside its immutable rendering directory.')
    return { path, file: candidate.file }
  } catch (error) {
    if (error.code === 'ENOENT') throw unavailable(`The retained SVG bytes for page ${identity.pageIndex + 1} at ${identity.version} are missing.`)
    throw error
  }
}

import fs from 'node:fs/promises'
import path from 'node:path'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'
import { isSolutionPage, mayReadUnregisteredSolutions, solutionGateFailsClosed } from '../../shared/solution-pages.mjs'

// Run before any /docs route. Authorization and disk lookup use the same
// decoded, normalized project-relative path, including encoded dot segments.
export function canonicalizeDocsRequest(req, res, next) {
  try {
    const parts = req.path.slice(1).split('/')
    if (parts.length < 2) return next()
    const name = decodeURIComponent(parts.shift())
    const rawFile = decodeURIComponent(parts.join('/'))
    if (!name || /[/\\\0]/.test(name) || name === '.' || name === '..' || /[\\\0]/.test(rawFile)) throw new Error('Invalid path')
    const filePath = rawFile ? path.posix.normalize(rawFile) : ''
    if (filePath === '..' || filePath.startsWith('../') || filePath.startsWith('/')) throw new Error('Invalid path')
    req.docsAsset = { name, filePath }
    const queryAt = req.url.indexOf('?')
    const query = queryAt < 0 ? '' : req.url.slice(queryAt)
    req.url = `/${encodeURIComponent(name)}/${filePath.split('/').map(encodeURIComponent).join('/')}${query}`
    next()
  } catch {
    res.status(404).json({ error: 'Not found' })
  }
}

const FRAMEWORK_ASSET = /(?:^|\/)site_libs\/.+\.(?:css|js|mjs|map|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|svg|ico)$/i
const PAGE_ASSET = /\.(?:css|js|mjs|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|svg|ico)$/i

export function isPublicFrameworkAsset(filePath) {
  return !filePath.startsWith('history/') && FRAMEWORK_ASSET.test(filePath)
}

function assignmentPage(file) {
  return String(file || '').replace(/^(?:app\/book|static\/book|app|static|_book)\//, '')
}

// Unknown downloads never acquire student access from their extension or from
// an arbitrary link. Only render dependencies of a permitted page do.
export async function classroomOutputAssetAccess({ store, name, principal, filePath, outputRoot }) {
  const assignments = store.assignmentsForSolutionBearingDoc(name)
  if (!assignments.length) {
    if (!solutionGateFailsClosed({ store, principal })) return { restricted: false, allowed: true }
    return unregisteredSolutionAssetAccess({ store, principal, filePath, outputRoot })
  }
  if (isPublicFrameworkAsset(filePath)) return { restricted: true, allowed: true, public: true }
  const instructor = assignments.some(assignment => store.isInstructorOf(principal, assignment.courseId))
  if (!PAGE_ASSET.test(filePath) || filePath.startsWith('history/')) return { restricted: true, allowed: instructor, public: false }
  try {
    outputRoot = await fs.realpath(outputRoot)
    const asset = await resolvePublishedAssetPath(outputRoot, filePath)
    if (!asset) return { restricted: true, allowed: instructor, public: false }
    const relative = path.relative(outputRoot, asset).split(path.sep).join('/')
    const pages = JSON.parse(await fs.readFile(path.join(outputRoot, 'page-info.json'), 'utf8'))
    if (!Array.isArray(pages)) return { restricted: true, allowed: instructor, public: false }
    let entitled = false
    for (const page of pages) {
      if (typeof page?.file !== 'string' || !page.file.endsWith('.html')) continue
      const sourcePage = page.source?.file?.replace(/\.solutions\.qmd$/i, '.qmd').replace(/\.(?:qmd|md|markdown|ipynb)$/i, '.html')
      // A solution destination may be a mixed course book. Only the recorded
      // assignment output is solution-bearing, not every chapter in that book.
      const unknownOutput = assignments.some(assignment => assignment.solutionsDocKey === name && !assignment.bookPageFile)
      const outputAssignments = assignments.filter(assignment => assignment.solutionsDocKey === name && assignment.bookPageFile
        && [page.file, sourcePage].some(file => file && assignmentPage(file) === assignmentPage(assignment.bookPageFile)))
      // The recorded assignment source is answer-bearing even when its
      // renderer supplied no variant mark (for example, a master outside
      // homework/). A genuine public chapter or separate handout is not that
      // source merely because it shares the project.
      // Setup records the input separately from its differently named output.
      const unknownSource = assignments.some(assignment => assignment.sourceDocKey === name
        && (!assignment.templateSourceFile || !page.source?.file))
      const sourceAssignments = assignments.filter(assignment => assignment.sourceDocKey === name
        && assignment.templateSourceFile && page.source?.file && (
          page.source.file === assignment.templateSourceFile
          || sourcePage === assignment.templateSourceFile.replace(/\.(?:qmd|md|markdown|ipynb)$/i, '.html')
        ))
      const solution = unknownOutput || outputAssignments.length > 0 || unknownSource || sourceAssignments.length > 0
        || page.variant === 'solutions' || /\.solutions\.qmd$/i.test(page.source?.file || '')
      const { paths } = collectHtmlArtifactPaths(outputRoot, { mainFiles: [page.file], followHtmlLinks: false })
      if (!paths.includes(relative)) continue
      if (!solution) return { restricted: true, allowed: true, public: true }
      // No mapping means no assignment-specific student grant; handing in an
      // unrelated task cannot resolve this. Instructors retain their grant.
      if (unknownSource || unknownOutput) continue
      const bearing = sourceAssignments.length ? sourceAssignments : outputAssignments.length ? outputAssignments
        : assignments.filter(assignment => assignmentPage(assignment.bookPageFile) === assignmentPage(sourcePage || page.file))
      if (!bearing.length && assignments.length === 1) bearing.push(assignments[0])
      if (bearing.some(assignment => store.maySeeSolutionsFor(assignment, principal))) entitled = true
    }
    return { restricted: true, allowed: instructor || entitled, public: false }
  } catch {
    return { restricted: true, allowed: instructor, public: false }
  }
}

/**
 * An asset of a project no assignment claims, on a classroom server or for a
 * student. A figure that only solution pages use is refused to all but an
 * instructor; anything a public page uses, and anything no page uses, is
 * served as before.
 */
async function unregisteredSolutionAssetAccess({ store, principal, filePath, outputRoot }) {
  const unrestricted = { restricted: false, allowed: true }
  if (isPublicFrameworkAsset(filePath)) return unrestricted
  const refused = { restricted: true, allowed: mayReadUnregisteredSolutions({ store, principal }), public: false }
  // An old render's files are not mapped to the current page list, so only an
  // instructor reads them here (the route still admits history separately).
  if (filePath.startsWith('history/')) return refused
  // A solution page's own figure directory, and any file named for solutions
  // (a key download, a `.solutions.qmd`), are solutions by name, whatever the
  // page list says or fails to say.
  if (/(?:^|\/)[^/]+(?:-|\.)solutions_files\//i.test(filePath) || /(?:^|\/)[^/]*solutions[^/]*$/i.test(filePath)) return refused
  if (!PAGE_ASSET.test(filePath)) return unrestricted
  try {
    outputRoot = await fs.realpath(outputRoot)
    const asset = await resolvePublishedAssetPath(outputRoot, filePath)
    if (!asset) return unrestricted
    const relative = path.relative(outputRoot, asset).split(path.sep).join('/')
    const pages = JSON.parse(await fs.readFile(path.join(outputRoot, 'page-info.json'), 'utf8'))
    if (!Array.isArray(pages)) return unrestricted
    let usedBySolution = false
    for (const page of pages) {
      if (typeof page?.file !== 'string' || !page.file.endsWith('.html')) continue
      const { paths } = collectHtmlArtifactPaths(outputRoot, { mainFiles: [page.file], followHtmlLinks: false })
      if (!paths.includes(relative)) continue
      if (!isSolutionPage({ file: page.file, page })) return unrestricted
      usedBySolution = true
    }
    return usedBySolution ? refused : unrestricted
  } catch {
    return unrestricted
  }
}

export function createClassroomOutputAssetGate({ store, projectsDir, resolvePrincipal }) {
  return async (req, res, next) => {
    const asset = req.docsAsset
    if (!asset || (req.method !== 'GET' && req.method !== 'HEAD') || /\.html$/i.test(asset.filePath)
      || asset.filePath.endsWith('/') || ['page-info.json', 'document-manifest.json'].includes(asset.filePath)) return next()
    const { name, filePath } = asset
    const outputRoot = path.join(projectsDir, name, 'output')
    const access = await classroomOutputAssetAccess({ store, name, principal: resolvePrincipal(req, store), filePath, outputRoot })
    if (!access.restricted) return next()
    if (!access.allowed) return res.status(403).json({ error: 'Classroom solution access requires instructor access or a submitted assignment' })
    // Ordinary render dependencies keep their original format-specific route
    // and admission. In particular, a qmd chapter asset still requires read auth.
    if (access.public) return next()
    // Historical reads still require operator admission in the existing route.
    if (filePath.startsWith('history/')) return next()
    let resolved
    try { resolved = await resolvePublishedAssetPath(outputRoot, filePath) } catch {
      return res.status(404).json({ error: 'Not found' })
    }
    if (!resolved) return res.status(404).json({ error: 'Not found' })
    res.set('Cache-Control', access.public ? 'public, max-age=3600' : 'private, no-store')
    return res.sendFile(path.resolve(resolved), { dotfiles: 'allow' })
  }
}

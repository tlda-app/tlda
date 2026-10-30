import fs from 'node:fs/promises'
import path from 'node:path'
import { collectHtmlArtifactPaths, isSupportedRenderDependency } from '../../cli/lib/html-artifact-files.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'
import { classroomPrincipal, requireClassroomDocumentAccess, requireClassroomDocumentReader } from '../routes/classroom-api.mjs'

const RENDERED_PAGE = /\.(?:html?|svg|png|jpe?g|webp|pdf)$/i
const outputPage = file => String(file || '').replace(/^(?:app\/book|static\/book|app|static|_book)\//, '')

// Only recorded private pages and their render dependencies remain mounted.
// Existing classroom predicates authorize those pages before legacy serving.
export function privateClassroomDocs({ store, projectsDir, readProject, allowReaderShell = true, sendPages = (_req, res, pages) => res.json(pages), sendManifest = null, sendAsset = null }) {
  return async (req, res, next) => {
    const refuse = () => res.status(404).json({ error: 'Not found' })
    const asset = req.docsAsset
    if (!asset || !['GET', 'HEAD'].includes(req.method)) return refuse()
    const { name, filePath } = asset
    if (!filePath || /^(?:history|static)\//.test(filePath)
      || (filePath === 'document-manifest.json' && !sendManifest) || req.query?._tldaPublishRaw === '1') return refuse()
    const submission = store.submissionDocumentOwner(name)
    const handouts = store.assignmentsForHandoutDoc(name)
    const assignments = store.assignmentsForSolutionBearingDoc(name).filter(assignment => assignment.solutionsDocKey === name)
    if (!submission && !handouts.length && !assignments.length) return refuse()
    try {
      const outputRoot = path.join(projectsDir, name, 'output')
      const pages = JSON.parse(await fs.readFile(path.join(outputRoot, 'page-info.json'), 'utf8'))
      if (!Array.isArray(pages)) return refuse()
      const project = handouts.length ? await readProject(name) : null
      const mainFile = project?.mainFile
      const roots = project?.documentRoots
      // Setup records one HTML main and the same sole root. A portable QMD
      // template is a different artifact, not an alias for this rendered root.
      const handoutMain = handouts.length === 1 && typeof mainFile === 'string'
        && mainFile === path.posix.normalize(mainFile) && !mainFile.startsWith('/') && !mainFile.startsWith('../') && !mainFile.includes('\\')
        && Array.isArray(roots) && roots.length === 1 && (typeof roots[0] === 'string' ? roots[0] : roots[0]?.path) === mainFile
        ? mainFile : null
      const privatePages = pages.flatMap(page => {
        if (!RENDERED_PAGE.test(page?.file || '')) return []
        if (submission) return [{ page, assignments: [], readerPages: [page.file] }]
        const sourcePage = page.source?.file?.replace(/\.solutions\.qmd$/i, '.qmd').replace(/\.(?:qmd|md|markdown|ipynb)$/i, '.html')
        const solutions = assignments.filter(assignment => assignment.bookPageFile
          && (outputPage(page.file) === outputPage(assignment.bookPageFile)
            || ((page.variant === 'solutions' || /\.solutions\.qmd$/i.test(page.source?.file || ''))
              && sourcePage && outputPage(sourcePage) === outputPage(assignment.bookPageFile))))
        const handout = handoutMain && page.file === handoutMain
        if (!solutions.length && !handout) return []
        return [{ page, assignments: solutions, readerPages: solutions.length ? solutions.map(assignment => assignment.bookPageFile) : [page.file] }]
      })
      if (!privatePages.length) return refuse()
      const principal = (req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal)(req, store)
      const admit = (owners, send = () => next()) => {
        const entitled = owners.filter(owner => !owner.assignments.length || owner.assignments.some(assignment => store.maySeeSolutionsFor(assignment, principal)))
        if (!entitled.length) return res.status(403).json({ error: 'Classroom solution access requires instructor access or a submitted assignment' })
        const readerPages = [...new Set(entitled.flatMap(owner => owner.readerPages))]
        req.params = { ...req.params, name }
        return requireClassroomDocumentReader(req, res, () => requireClassroomDocumentAccess(req, res, () => {
          req.classroomPrivateOutputPages = readerPages
          send(entitled)
        }), name, { solutionPages: readerPages, metadata: filePath === 'page-info.json' || filePath === 'document-manifest.json' })
      }
      if (filePath === 'document-manifest.json') return admit(privatePages, entitled => {
        res.set('Cache-Control', 'private, no-store')
        return sendManifest(req, res, entitled.map(owner => owner.page))
      })
      if (filePath === 'page-info.json') return admit(privatePages, entitled => {
        res.set('Cache-Control', 'private, no-store')
        return sendPages(req, res, entitled.map(owner => owner.page))
      })
      // Returned-work URLs open the existing app wrapper for this private
      // solution page while the deployment still serves its frontend shell.
      if (filePath.startsWith('app/')) {
        const owners = privatePages.filter(owner => outputPage(owner.page.file) === outputPage(filePath))
        // The existing app route redeems the one-use handoff after serving
        // only its public shell. It never grants private output on this GET.
        if (allowReaderShell && req.query?._tldaShape == null && typeof req.query?.handoff === 'string' && req.query.handoff
          && owners.some(owner => owner.assignments.some(assignment => assignment.courseId === req.query?.course))) return next()
        if (owners.length) return admit(owners)
      }
      const resolved = await resolvePublishedAssetPath(outputRoot, filePath)
      if (!resolved) return refuse()
      const relative = path.relative(await fs.realpath(outputRoot), resolved).split(path.sep).join('/')
      if (!privatePages.some(owner => owner.page.file === relative)
        && (!isSupportedRenderDependency(filePath) || !isSupportedRenderDependency(relative))) return refuse()
      const owners = privatePages.filter(owner => owner.page.file === relative
        || collectHtmlArtifactPaths(outputRoot, { mainFiles: [owner.page.file], renderDependenciesOnly: true }).paths.includes(relative))
      return owners.length ? admit(owners, () => {
        if (filePath.endsWith('.html')) {
          req.classroomPrivateEmbeddedHtml = !owners.some(owner => owner.page.file === relative)
          return next()
        }
        if (sendAsset) return sendAsset(req, res)
        return res.set('Cache-Control', 'private, no-store').sendFile(path.resolve(resolved), { dotfiles: 'allow' })
      }) : refuse()
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return next(error)
      return refuse()
    }
  }
}

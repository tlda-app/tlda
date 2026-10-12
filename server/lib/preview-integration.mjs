/**
 * Preview serves the current integration choice: the selected retained
 * artifact of every book-manifest member, linked, halved, and delivered to
 * the preview file server. Runs after a member publish (in-process hook) or
 * from the watch loop (out-of-process runner); both call
 * `runPreviewIntegration` with the same inputs.
 *
 * Replaces the book-build trigger (`refreshPreviewCopy`, keyed on a whole
 * book build): no book is ever built here. Every byte delivered comes from
 * member artifacts plus the carried landing and vendor assets.
 *
 * Non-fatal by contract: a failed refresh logs and leaves the served tree
 * alone, exactly like the trigger it replaces.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import lockfile from 'proper-lockfile'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'
import { linkBook } from './book-link.mjs'
import { listRootArtifacts, readArtifact } from './build-artifacts.mjs'
import { declaredEntriesOfRevision } from './build-quarto-project.mjs'
import { ROOT_REDIRECT, publicationRedirect } from './course-publication-build.mjs'
import { extractHtmlToc } from './html-toc-extractor.mjs'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { createCourseDocumentManifest } from './course-document-manifest.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'
import { patchStagedTreeForDestination, previewManifest, sendPreviewCopy } from './publish-copy.mjs'

export const PREVIEW_PUBLIC_BASE_URL = 'https://imac.cormorant-matrix.ts.net:10000'

const LOCAL_LINK_REF = /<a\b[^>]*\bhref=(["'])(.*?)\1/gi
const execFileAsync = promisify(execFile)

function newestRetained(project, root, branch, storeRoot) {
  const builds = listRootArtifacts(project, root, branch, storeRoot)
  if (builds.length === 0) return null
  builds.sort((a, b) => String(b.provenance?.retainedAt || '') < String(a.provenance?.retainedAt || '') ? -1 : 1)
  return { ...builds[0], root: builds[0].provenance.root }
}

/**
 * The member's chosen artifact: its selection, else its newest retained
 * build. A member with neither is reported, never synthesized.
 */
export function readIntegrationArtifact(project, root, branch, storeRoot) {
  const selected = readArtifact(project, root, branch, { storeRoot })
  if (selected) return { entry: selected, via: 'selected' }
  const newest = newestRetained(project, root, branch, storeRoot)
  if (newest) return { entry: newest, via: 'newest' }
  return { entry: null, via: 'none' }
}

/**
 * Manifest roots with a member project behind them. Multiple output pages
 * remain attached to their one declared source root.
 */
export function integrationItems(spec, projectsDir) {
  const items = []
  const skipped = []
  for (const source of [...(spec.documents || []), ...(spec.decks || [])]) {
    const project = bookItemProjectName(source)
    if (!existsSync(join(projectsDir, project))) {
      skipped.push({ source, reason: `no member project ${project}` })
      continue
    }
    items.push({ project, root: source, branch: 'main' })
  }
  return { items, skipped, assets: [...(spec.assets || [])], outputs: [...(spec.outputs || [])] }
}

function hasDeclaredOutput(artifact, output) {
  if (!output || typeof output.source !== 'string' || typeof output.file !== 'string') return true
  const file = output.file.replace(/\\/g, '/')
  if (!file || file.startsWith('/') || file.split('/').some(part => part === '..' || part === '') || !/\.html?$/i.test(file)) {
    return true
  }
  const source = resolve(artifact.output)
  const target = resolve(source, file)
  const pathFromArtifact = relative(source, target)
  if (!pathFromArtifact || pathFromArtifact === '..' || pathFromArtifact.startsWith(`..${sep}`)) return true
  return existsSync(target) && statSync(target).isFile()
}

function copyCourseAssetsToBook(courseDir, bookDir, assets, log) {
  const skipped = []
  for (const rel of assets) {
    const source = join(courseDir, rel)
    if (!existsSync(source)) {
      const item = { source: rel, reason: 'asset missing' }
      skipped.push(item)
      log(`[preview-integration] skipped ${rel}: asset missing`)
      continue
    }
    const destination = join(bookDir, rel)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(source, destination)
  }
  return skipped
}

function landingLinksNotCarried(html, staticDir) {
  const missing = new Set()
  const base = 'https://tlda-preview.invalid/static/'
  const root = resolve(staticDir)
  for (const match of html.matchAll(LOCAL_LINK_REF)) {
    const href = match[2].trim()
    let parsed
    try { parsed = new URL(href, base) } catch { continue }
    if (parsed.origin !== 'https://tlda-preview.invalid') continue
    let rel = parsed.pathname
    if (rel.startsWith('/static/')) rel = rel.slice('/static/'.length)
    else rel = rel.replace(/^\/+/, '')
    let decoded
    try { decoded = decodeURIComponent(rel) } catch { decoded = rel }
    const target = resolve(root, decoded)
    if (target !== root && !target.startsWith(`${root}${sep}`)) continue
    if (!existsSync(target)) missing.add(href)
  }
  return [...missing]
}

/**
 * The static half: linked member bytes under book/, the landing rendered from
 * the current index source, its course-owned resources, and the linker's
 * manifests at the half root.
 */
export async function assembleStaticHalf({ linkedBookDir, courseDir, assets = [], staticDir, log = () => {} }) {
  mkdirSync(staticDir, { recursive: true })
  const bookDir = join(staticDir, 'book')
  rmSync(bookDir, { recursive: true, force: true })
  mkdirSync(bookDir, { recursive: true })
  for (const entry of readdirSync(linkedBookDir)) {
    cpSync(join(linkedBookDir, entry), join(bookDir, entry), { recursive: true })
  }
  let skippedAssets = []
  if (assets.length) {
    if (!courseDir || !existsSync(courseDir)) throw new Error('preview integration assets require an existing courseDir')
    skippedAssets = copyCourseAssetsToBook(courseDir, bookDir, assets, log)
  }
  const renderer = join(courseDir, 'bin', 'render-landing-page.py')
  const index = join(courseDir, 'index.qmd')
  if (!existsSync(renderer)) throw new Error(`course landing renderer is absent: ${renderer}`)
  if (!existsSync(index)) throw new Error(`course landing input is absent: ${index}`)
  const rendered = await execFileAsync('python3', [renderer, index, staticDir], {
    cwd: courseDir,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  if (rendered.stdout.trim()) log(`[preview-integration] ${rendered.stdout.trim()}`)
  const landing = readFileSync(join(staticDir, 'index.html'), 'utf8')
  // The landing is the index the app reads too. Do not carry the retained
  // book index's independently rendered schedule beside it.
  writeFileSync(join(bookDir, 'index.html'), publicationRedirect('../index.html'))
  const linkedPages = JSON.parse(readFileSync(join(linkedBookDir, 'page-info.json'), 'utf8'))
  const pages = linkedPages.map(page => page.file === 'index.html'
    ? { ...page, file: 'index.html', title: '', build: undefined }
    : { ...page, file: `book/${page.file}` })
  // Instrument the one static tree before it is reviewed. Both plain-file
  // hosts and preview serve these exact bytes; only canvas requests activate
  // the existing bridge. Each assembly starts from retained member output.
  for (const page of pages) {
    const path = join(staticDir, page.file)
    const html = readFileSync(path, 'utf8')
    writeFileSync(path, page.variant === 'slides'
      ? injectSlidesBridge(html, { publication: true })
      : injectBridge(html, '', '', { publication: true }))
  }
  writeFileSync(join(staticDir, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  const toc = extractHtmlToc(staticDir, pages)
  writeFileSync(join(staticDir, 'toc.json'), `${JSON.stringify(toc, null, 2)}\n`)
  const missingLinks = landingLinksNotCarried(landing, staticDir)
  for (const href of missingLinks) log(`[preview-integration] landing link not carried: ${href}`)
  return { bookDir, pages, toc, skippedAssets, missingLinks }
}

function integrationManifestEntry({ pages, spec, contentTime }) {
  const pageFiles = pages.map(page => `static/${page.file}`)
  return {
    name: 'qtm285-book',
    title: 'Prediction, Inference, and Causality I',
    mainFile: 'index.qmd',
    format: 'qmd',
    documentRoots: [...(spec.documents || []), ...(spec.decks || [])]
      .map(path => ({ path, format: /\.md$/i.test(path) && !/\.qmd$/i.test(path) ? 'markdown' : 'qmd' })),
    pages: pages.length,
    pageFiles,
    classSiteUrl: 'https://qtm285.github.io/static',
    previewUrl: `${PREVIEW_PUBLIC_BASE_URL}/static`,
    buildStatus: 'success',
    // Content-derived, never wall-clock: identical member versions assemble
    // byte-identical trees, which is what makes tree-unchanged detection true.
    lastBuild: contentTime,
    lastBuildSuccess: contentTime,
    linkedAt: contentTime,
  }
}

function readState(statePath) {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch { return {} }
}

/**
 * Link the current member artifacts, install both halves, and deliver the
 * tree when it differs from what is serving. All inputs are explicit paths
 * so the runner needs no project-store init.
 */
export async function runPreviewIntegration({
  courseDir, projectsDir, storeRoot, branch = 'main',
  staticDir, distDir, configDir, receiverUrl, secret,
  statePath,
  workRoot = tmpdir(), log = console.log,
}) {
  for (const [label, dir] of [['courseDir', courseDir], ['projectsDir', projectsDir], ['storeRoot', storeRoot]]) {
    if (!dir || !existsSync(dir)) throw new Error(`preview integration requires an existing ${label}`)
  }
  mkdirSync(dirname(statePath), { recursive: true })
  const release = await lockfile.lock(statePath, { realpath: false, stale: 120000, update: 15000, retries: { retries: 20, minTimeout: 250, maxTimeout: 2000 } })
  try {
    return await runLocked()
  } finally {
    await release().catch(() => {})
  }

  async function runLocked() {
    const spec = await deriveCourseBookSpec(courseDir, () => {})
    const { items, skipped, assets, outputs } = integrationItems(spec, projectsDir)
    const linked = []
    const artifactByRoot = new Map()
    const missing = []
    const retainedAts = []
    for (const item of items) {
      const { entry, via } = readIntegrationArtifact(item.project, item.root, branch, storeRoot)
      if (!entry) missing.push({ ...item, reason: 'no retained artifact' })
      else {
        if (via === 'newest') log(`[preview-integration] ${item.project}: no selection; linking newest retained build ${entry.buildId}`)
        linked.push(item)
        artifactByRoot.set(item.root, entry)
        if (entry.provenance?.retainedAt) retainedAts.push(entry.provenance.retainedAt)
      }
    }
    const notCarried = [...skipped, ...missing]
    for (const item of notCarried) {
      log(`[preview-integration] skipped ${item.source || item.root}: ${item.reason}`)
    }
    const contentTime = retainedAts.length ? retainedAts.sort().at(-1) : new Date().toISOString()
    if (linked.length === 0) {
      log('[preview-integration] no member artifacts retained yet; keeping the served tree')
      return { delivered: false, reason: 'no member artifacts yet', members: 0, skipped: notCarried }
    }
    const carriedOutputs = []
    const missingOutputs = []
    for (const output of outputs) {
      const artifact = artifactByRoot.get(output?.source)
      if (artifact && hasDeclaredOutput(artifact, output)) {
        carriedOutputs.push(output)
      } else {
        missingOutputs.push({ source: output.file, reason: 'declared output missing' })
        log(`[preview-integration] not carried: ${output.file}`)
      }
    }
    const linkable = linked.filter(item => {
      const selected = outputs.filter(output => output?.source === item.root)
      return selected.length === 0 || selected.some(output => carriedOutputs.includes(output))
    })
    if (linkable.length === 0) {
      const skipped = [...notCarried, ...missingOutputs]
      log('[preview-integration] no declared page outputs are available; keeping the served tree')
      return { delivered: false, reason: 'no declared page outputs available', members: 0, skipped }
    }
    let declaredEntries = null
    try { declaredEntries = declaredEntriesOfRevision(courseDir) } catch (error) {
      log(`[preview-integration] chapter levels unavailable (${error?.message || error}); linking without them`)
    }
    const workDir = join(workRoot, `tlda-preview-integration-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
    const linkedDir = join(workDir, 'linked')
    const linkedBookDir = join(linkedDir, '_book')
    let report
    try {
      report = linkBook({
        project: 'course-publication', branch,
        items: linkable, declaredRoots: linkable.map(item => item.root),
        declaredEntries, outputs: carriedOutputs, into: linkedBookDir, storeRoot, log,
      })
      const linkedPageInfoPath = join(linkedBookDir, 'page-info.json')
      const hasLinkedPageInfo = existsSync(linkedPageInfoPath)
      const linkedPageCount = Array.isArray(report?.pages) ? report.pages.length : null
      if (!hasLinkedPageInfo || !(linkedPageCount > 0)) {
        throw new Error(`[preview-integration] course-publication on ${branch}: linked page-info.json ${hasLinkedPageInfo ? 'exists' : 'is absent'}; report page count ${linkedPageCount ?? 'unavailable'}; refusing to assemble the publication`)
      }
      // Deterministic link stamp (see integrationManifestEntry): the linker
      // stamps wall-clock; the integration restamps content time. Guarded —
      // if the report shape ever changes this degrades to wall-clock.
      try {
        const reportPath = join(linkedBookDir, 'link-report.json')
        const linkReport = JSON.parse(readFileSync(reportPath, 'utf8'))
        if (linkReport && typeof linkReport === 'object' && 'linkedAt' in linkReport) {
          linkReport.linkedAt = contentTime
          writeFileSync(reportPath, `${JSON.stringify(linkReport, null, 2)}\n`)
        }
      } catch { /* keep the linker's own stamp */ }
      const staging = join(workDir, 'staging')
      mkdirSync(staging, { recursive: true })
      writeFileSync(join(staging, 'index.html'), ROOT_REDIRECT)
      const staticHalf = await assembleStaticHalf({
        linkedBookDir,
        courseDir,
        assets,
        staticDir: join(staging, 'static'), log,
      })
      // The app carries metadata and a shell, not another copy of the book.
      mkdirSync(join(staging, 'app'), { recursive: true })
      for (const page of staticHalf.pages) {
        const entry = join(staging, 'app', page.file)
        mkdirSync(dirname(entry), { recursive: true })
        const shell = relative(dirname(entry), join(staging, 'app.html')).split(sep).join('/')
        writeFileSync(entry, publicationRedirect(`${shell}?location=${encodeURIComponent(page.file)}`))
      }
      const oldBookEntry = join(staging, 'app', 'book', 'index.html')
      mkdirSync(dirname(oldBookEntry), { recursive: true })
      writeFileSync(oldBookEntry, publicationRedirect('../../app.html?location=index.html'))
      writeFileSync(join(staging, 'app', 'page-info.json'), `${JSON.stringify(staticHalf.pages, null, 2)}\n`)
      writeFileSync(join(staging, 'page-info.json'), `${JSON.stringify(staticHalf.pages.map(page => ({ ...page, file: `static/${page.file}` })), null, 2)}\n`)
      writeFileSync(join(staging, 'toc.json'), `${JSON.stringify(staticHalf.toc, null, 2)}\n`)
      writeDocumentManifest(staging, createCourseDocumentManifest(staticHalf.pages, 'static/'))
      const skipped = [...notCarried, ...missingOutputs, ...staticHalf.skippedAssets]
      const now = new Date().toISOString()
      const patched = await patchStagedTreeForDestination({
        staging, distDir, configDir,
        document: { name: 'qtm285-book', record: integrationManifestEntry({ pages: staticHalf.pages, spec, contentTime }) },
      })
      const manifest = await previewManifest(staging)
      const state = readState(statePath)
      if (state.rootSha256 && state.rootSha256 === manifest.rootSha256) {
        return { delivered: false, reason: 'tree unchanged', root: manifest.rootSha256, members: linked.length, skipped, landingLinksNotCarried: staticHalf.missingLinks }
      }
      const sent = await sendPreviewCopy({ from: staging, url: receiverUrl, secret })
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, `${JSON.stringify({ rootSha256: manifest.rootSha256, deliveredAt: now, members: linked.length }, null, 2)}\n`)
      log(`[preview-integration] delivered ${sent.files} changed file(s), root ${sent.rootSha256.slice(0, 12)}, pointed at ${patched.config.store.ws}`)
      return { delivered: true, root: sent.rootSha256, files: sent.files, members: linked.length, skipped, landingLinksNotCarried: staticHalf.missingLinks }
    } finally {
      if (process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR === '1') log(`[preview-integration] work dir kept: ${workDir}`)
      else rmSync(workDir, { recursive: true, force: true })
    }
  }
}

function previewEnv() {
  return {
    enabled: process.env.TLDA_PREVIEW_INTEGRATION === '1',
    storeRoot: process.env.TLDA_PREVIEW_ARTIFACT_STORE || null,
    courseProject: process.env.TLDA_PREVIEW_COURSE_PROJECT || 'index',
    projectsDir: process.env.PROJECTS_DIR || null,
    staticDir: process.env.TLDA_STATIC_DIR || null,
    destination: process.env.TLDA_PREVIEW_DESTINATION || null,
    host: process.env.TLDA_PREVIEW_HOST || null,
    secret: process.env.TLDA_PREVIEW_COPY_SECRET || '',
    statePath: process.env.TLDA_PREVIEW_STATE || null,
  }
}

/**
 * Post-publish hook: after a member publishes, refresh the preview from the
 * current integration. Non-fatal — logs and returns, never throws into the
 * publish path.
 */
export async function refreshPreviewFromIntegration(name, { distDir, getProjectsDir, log = console.log } = {}) {
  const env = previewEnv()
  if (!env.enabled) return { triggered: false, reason: 'TLDA_PREVIEW_INTEGRATION is not set' }
  // Name the missing variable rather than letting it surface as a node internal.
  // Switching the flag on with an incomplete environment used to fail with
  // `The "path" argument must be of type string. Received null` from the join
  // below — a message that tells the reader nothing about which of the seven
  // values is absent, on the one code path nobody has exercised in production.
  const projectsDirValue = getProjectsDir ? getProjectsDir() : env.projectsDir
  const required = {
    PROJECTS_DIR: projectsDirValue,
    TLDA_PREVIEW_ARTIFACT_STORE: env.storeRoot,
    TLDA_STATIC_DIR: env.staticDir,
    TLDA_PREVIEW_DESTINATION: env.destination,
  }
  const absent = Object.entries(required).filter(([, value]) => !value).map(([key]) => key)
  if (absent.length) {
    return {
      triggered: false,
      reason: `TLDA_PREVIEW_INTEGRATION=1 but ${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} not set`,
    }
  }
  try {
    const projectsDir = projectsDirValue
    const courseDir = join(projectsDir, env.courseProject, 'source')
    const spec = await deriveCourseBookSpec(courseDir, () => {})
    const memberNames = new Set([...(spec.documents || []), ...(spec.decks || [])].map(bookItemProjectName))
    if (!memberNames.has(name)) return { triggered: false, reason: `${name} is not a book member` }
    const result = await runPreviewIntegration({
      courseDir, projectsDir, storeRoot: env.storeRoot,
      staticDir: env.staticDir, distDir, configDir: env.destination,
      receiverUrl: `${env.host}/api/preview-copy`, secret: env.secret,
      statePath: env.statePath || `${env.staticDir}.integration-state.json`,
      log,
    })
    log(`[preview-integration] after ${name}: ${result.delivered ? `delivered ${result.files} file(s), root ${result.root.slice(0, 12)}` : result.reason}`
      + ` (${result.members} member(s))`)
    return { triggered: true, ...result }
  } catch (error) {
    log(`[preview-integration] refresh after ${name} failed (preview keeps serving): ${error?.message || error}`)
    return { triggered: true, delivered: false, error: error?.message || String(error) }
  }
}

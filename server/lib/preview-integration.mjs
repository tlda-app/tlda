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
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'
import { linkBook } from './book-link.mjs'
import { listRootArtifacts, readArtifact } from './build-artifacts.mjs'
import { declaredEntriesOfRevision } from './build-quarto-project.mjs'
import { assembleCourseAppSite } from './course-app-build.mjs'
import { ROOT_REDIRECT, moveAppBook } from './course-publication-build.mjs'
import { patchStagedTreeForDestination, previewManifest, sendPreviewCopy } from './publish-copy.mjs'

export const PREVIEW_SEED_BASE_URL = 'https://qtm285.github.io'
export const PREVIEW_PUBLIC_BASE_URL = 'https://imac.cormorant-matrix.ts.net:10000'

// Served-tree files the pipeline carries rather than generates: the landing
// (hand-maintained; no template or generator exists) plus vendor/hand assets
// with no course source. Everything else under static/ comes from the linked
// integration, so a dropped member vanishes instead of lingering.
const CARRIED_STATIC_TOP = ['index.html']
const CARRIED_STATIC_DIRS = ['css', 'images']
const CARRIED_BOOK_FILES = ['classroom-index.js']

const LOCAL_ASSET_REF = /(?:href|src)="([^"#]+?)"/g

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
 * Manifest items with a member project behind them. Solutions renders have
 * no projects (nothing builds them as members) and are reported, not linked.
 */
export function integrationItems(spec, projectsDir) {
  const items = []
  const skipped = []
  for (const source of [...(spec.documents || []), ...(spec.decks || [])]) {
    if (/\.solutions\.qmd$/i.test(source)) {
      skipped.push({ source, reason: 'solutions have no member project' })
      continue
    }
    const project = bookItemProjectName(source)
    if (!existsSync(join(projectsDir, project))) {
      skipped.push({ source, reason: `no member project ${project}` })
      continue
    }
    items.push({ project, root: source, branch: 'main' })
  }
  return { items, skipped, assets: [...(spec.assets || [])] }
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

function collectLocalAssetRefs(html) {
  const refs = new Set()
  for (const match of html.matchAll(LOCAL_ASSET_REF)) {
    const ref = match[1].trim()
    if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(ref)) continue
    refs.add(ref.split('?')[0])
  }
  return [...refs]
}

async function fetchText(fetchImpl, url) {
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`seed fetch failed: ${url} returned ${response.status}`)
  return await response.text()
}

/**
 * The static half: linked member bytes under book/, the carried landing,
 * vendor assets, and the linker's manifests at the half root. First run with
 * no served tree seeds the carried files from the published site (read-only;
 * logged); afterwards the served tree is the source and the seed is never
 * re-fetched.
 */
export async function assembleStaticHalf({ linkedBookDir, courseDir, assets = [], servedStaticDir, staticDir, seedBaseUrl = PREVIEW_SEED_BASE_URL, fetchImpl = fetch, log = () => {} }) {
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
  const servedBookDir = servedStaticDir ? join(servedStaticDir, 'book') : null
  const servedExists = name => servedStaticDir && existsSync(join(servedStaticDir, name))
  const seedFile = async (rel, dest) => {
    const text = await fetchText(fetchImpl, `${seedBaseUrl}/static/${rel}`)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, text)
  }
  // Seed once, carry forever: when a served tree stands it is the complete
  // carried set, so no fetch runs (a file absent there was absent at seed).
  // Only a missing served tree seeds from the published site.
  const seeding = !servedStaticDir
  let seeded = false
  for (const name of CARRIED_STATIC_TOP) {
    const dest = join(staticDir, name)
    if (servedExists(name)) cpSync(join(servedStaticDir, name), dest)
    else if (seeding) { await seedFile(name, dest); seeded = true }
  }
  for (const dir of CARRIED_STATIC_DIRS) {
    const dest = join(staticDir, dir)
    if (servedExists(dir)) cpSync(join(servedStaticDir, dir), dest, { recursive: true })
    else if (seeding) {
      const landing = readFileSync(join(staticDir, 'index.html'), 'utf8')
      const refs = collectLocalAssetRefs(landing).filter(ref => ref === dir || ref.startsWith(`${dir}/`))
      for (const ref of refs) await seedFile(ref, join(staticDir, ref))
      seeded = true
    }
  }
  for (const name of CARRIED_BOOK_FILES) {
    const dest = join(bookDir, name)
    if (servedBookDir && existsSync(join(servedBookDir, name))) cpSync(join(servedBookDir, name), dest)
    else if (seeding) {
      try { await seedFile(`book/${name}`, dest); seeded = true }
      catch { log(`[preview-integration] book asset ${name} absent from served tree and seed; skipping`) }
    }
  }
  for (const name of ['page-info.json', 'toc.json']) {
    if (existsSync(join(bookDir, name))) cpSync(join(bookDir, name), join(staticDir, name))
  }
  if (seeded) log('[preview-integration] seeded carried static files from the published site (one-time)')
  return { bookDir, skippedAssets }
}

function integrationManifestEntry({ linked, spec, contentTime }) {
  const pageFiles = linked.pages.map(page => page.file).filter(Boolean)
  return {
    name: 'qtm285-book',
    title: 'Prediction, Inference, and Causality I',
    mainFile: 'index.qmd',
    format: 'qmd',
    documentRoots: [...(spec.documents || []), ...(spec.decks || [])]
      .map(path => ({ path, format: /\.md$/i.test(path) && !/\.qmd$/i.test(path) ? 'markdown' : 'qmd' })),
    pages: linked.pages.length,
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
  statePath, seedBaseUrl = PREVIEW_SEED_BASE_URL, fetchImpl = fetch,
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
    const { items, skipped, assets } = integrationItems(spec, projectsDir)
    const linked = []
    const missing = []
    const retainedAts = []
    for (const item of items) {
      const { entry, via } = readIntegrationArtifact(item.project, item.root, branch, storeRoot)
      if (!entry) missing.push({ ...item, reason: 'no retained artifact' })
      else {
        if (via === 'newest') log(`[preview-integration] ${item.project}: no selection; linking newest retained build ${entry.buildId}`)
        linked.push(item)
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
        items: linked, declaredRoots: linked.map(item => item.root),
        declaredEntries, into: linkedBookDir, storeRoot, log,
      })
      // The app compiler reads page-info.json at the built root, beside _book.
      const linkedPageInfoPath = join(linkedBookDir, 'page-info.json')
      const hasLinkedPageInfo = existsSync(linkedPageInfoPath)
      const linkedPageCount = Array.isArray(report?.pages) ? report.pages.length : null
      if (!hasLinkedPageInfo || !(linkedPageCount > 0)) {
        throw new Error(`[preview-integration] course-publication on ${branch}: linked page-info.json ${hasLinkedPageInfo ? 'exists' : 'is absent'}; report page count ${linkedPageCount ?? 'unavailable'}; refusing to assemble the publication`)
      }
      writeFileSync(join(linkedDir, 'page-info.json'), `${JSON.stringify(report.pages.map(page => ({ ...page, file: `_book/${page.file}` })), null, 2)}\n`)
      if (existsSync(join(linkedBookDir, 'toc.json'))) cpSync(join(linkedBookDir, 'toc.json'), join(linkedDir, 'toc.json'))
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
      const previousStaticDir = join(staticDir, 'static')
      const staticHalf = await assembleStaticHalf({
        linkedBookDir,
        courseDir,
        assets,
        servedStaticDir: existsSync(join(previousStaticDir, 'index.html')) ? previousStaticDir : null,
        staticDir: join(staging, 'static'), seedBaseUrl, fetchImpl, log,
      })
      const skipped = [...notCarried, ...staticHalf.skippedAssets]
      const app = await assembleCourseAppSite(courseDir, join(staging, 'static', 'index.html'), linkedDir, join(staging, 'app'))
      moveAppBook(join(staging, 'app'), app)
      const now = new Date().toISOString()
      const patched = await patchStagedTreeForDestination({
        staging, distDir, configDir,
        document: { name: 'qtm285-book', record: integrationManifestEntry({ linked: report, spec, contentTime }) },
      })
      const manifest = await previewManifest(staging)
      const state = readState(statePath)
      if (state.rootSha256 && state.rootSha256 === manifest.rootSha256) {
        return { delivered: false, reason: 'tree unchanged', root: manifest.rootSha256, members: linked.length, skipped }
      }
      const sent = await sendPreviewCopy({ from: staging, url: receiverUrl, secret })
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, `${JSON.stringify({ rootSha256: manifest.rootSha256, deliveredAt: now, members: linked.length }, null, 2)}\n`)
      log(`[preview-integration] delivered ${sent.files} changed file(s), root ${sent.rootSha256.slice(0, 12)}, pointed at ${patched.config.store.ws}`)
      return { delivered: true, root: sent.rootSha256, files: sent.files, members: linked.length, skipped }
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

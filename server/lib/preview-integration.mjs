/**
 * Preview serves the current integration choice: the selected retained
 * artifact of every book-manifest member, linked, halved, and delivered to
 * the preview file server. Runs after a member publish (in-process hook) or
 * from the watch loop (out-of-process runner); both call
 * `runPreviewIntegration` with the same inputs.
 *
 * Replaces the book-build trigger (`refreshPreviewCopy`, keyed on a whole
 * book build): no book is ever built here. Delivery uses member artifacts,
 * checked homework derivations, and the carried landing and vendor assets.
 *
 * Non-fatal by contract: a failed refresh logs and leaves the served tree
 * alone, exactly like the trigger it replaces.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import lockfile from 'proper-lockfile'
import { atomicWrite } from '../../shared/atomic-write.mjs'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { bookItemProjectName } from '../../shared/quarto-project-config.mjs'
import { linkBookOffLoop, retainedLessonOutputs } from './book-link.mjs'
import { describeArtifactMiss, listRootArtifacts, retainedArtifact } from './build-artifacts.mjs'
import { declaredEntriesOfRevision } from './build-quarto-project.mjs'
import { ROOT_REDIRECT, appPageRedirectStub, publicationRedirect } from './course-publication-build.mjs'
import { injectPublicationBridge } from './html-injector.mjs'
import { injectFileAppSwitch, injectHomeScreen } from './presentation-switch.mjs'
import { createCourseDocumentManifest } from './course-document-manifest.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'
import { declaredSolutionPages, patchStagedTreeForDestination, previewManifest, sendPreviewCopy, swapPreviewCopyIntoPlace } from './publish-copy.mjs'
import { assertNoSolutionLeak, isHomeworkHandoutPage } from '../../shared/solution-pages.mjs'
import { copyTree } from './clone-tree.mjs'
import { readAcceptedCourseSources } from './course-preview-sources.mjs'
import { classroomDeliveryCache, isHomeworkMaster, readClassroomDelivery, startClassroomDelivery } from './classroom-delivery.mjs'

export const PREVIEW_PUBLIC_BASE_URL = 'https://imac.cormorant-matrix.ts.net:10000'

const HTML_WORKER_PATH = fileURLToPath(new URL('./preview-integration-html-worker.mjs', import.meta.url))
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
 *
 * A SELECTION WHOSE BYTES ARE GONE FALLS THROUGH to the newest retained build,
 * which is the same fallback a member with no selection already takes, and
 * `newestRetained` filters on `output/` existing so it cannot hand back
 * another set of missing bytes. Preview refresh is non-fatal by contract, so
 * raising here left the served tree untouched and said nothing about why — a
 * member silently frozen at whatever it last published. The miss is carried
 * out with the result instead.
 */
export function readIntegrationArtifact(project, root, branch, storeRoot) {
  let miss = null
  const selected = retainedArtifact(project, root, branch, { storeRoot, onMiss: (found) => { miss = found } })
  if (selected) return { entry: selected, via: 'selected' }
  const newest = newestRetained(project, root, branch, storeRoot)
  if (newest) return { entry: newest, via: 'newest', ...(miss ? { miss } : {}) }
  return { entry: null, via: 'none', ...(miss ? { miss } : {}) }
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

/** The retained build's own file at this course path, or null. */
function retainedFile(artifact, file) {
  const path = String(file || '').replace(/\\/g, '/')
  if (!path || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '')) return null
  const output = artifact.deliveryOutput && existsSync(join(artifact.deliveryOutput, path)) ? artifact.deliveryOutput : artifact.output
  const target = resolve(output, path)
  const fromArtifact = relative(resolve(output), target)
  if (!fromArtifact || fromArtifact.startsWith(`..${sep}`)) return null
  return existsSync(target) && statSync(target).isFile() ? target : null
}

function hasDeclaredOutput(artifact, output) {
  if (!output || typeof output.source !== 'string' || typeof output.file !== 'string') return true
  const file = output.file.replace(/\\/g, '/')
  if (!file || file.startsWith('/') || file.split('/').some(part => part === '..' || part === '') || !/\.html?$/i.test(file)) {
    return true
  }
  const source = resolve(artifact.deliveryOutput && existsSync(join(artifact.deliveryOutput, file)) ? artifact.deliveryOutput : artifact.output)
  const target = resolve(source, file)
  const pathFromArtifact = relative(source, target)
  if (!pathFromArtifact || pathFromArtifact === '..' || pathFromArtifact.startsWith(`..${sep}`)) return true
  return existsSync(target) && statSync(target).isFile()
}

/** Prepare the existing member/output selection once, without serving or sending it. */
export async function preparePreviewIntegration({ courseDir, projectsDir, storeRoot, branch = 'main', sourceBindings = null, spec = null, deliveryCache = null, log = () => {} }) {
  if (sourceBindings !== null && spec !== null) throw new Error('Preview preparation takes source bindings or one prepared generator result, not both')
  const selection = spec ?? await deriveCourseBookSpec(courseDir, { sourceBindings })
  const { items, skipped, assets, outputs } = integrationItems(selection, projectsDir)
  const linked = []
  const artifactByRoot = new Map()
  const missing = []
  const retainedAts = []
  for (const item of items) {
    let { entry, via, miss } = readIntegrationArtifact(item.project, item.root, branch, storeRoot)
    // Said whether or not a fallback was found, because a member served from
    // an older build than the one selected for it is a different fact from a
    // member served from its selection, and the log is where that is read.
    if (miss) log(`[preview-integration] ${item.project}: ${describeArtifactMiss(miss)}`)
    if (!entry) missing.push({ ...item, reason: miss ? `selected build ${miss.buildId} has no compiled output (${miss.cause})` : 'no retained artifact' })
    else {
      if (via === 'newest') log(`[preview-integration] ${item.project}: ${miss ? `selected build ${miss.buildId} has no compiled output; linking` : 'no selection; linking'} newest retained build ${entry.buildId}`)
      let deliveryOutput = null
      if (deliveryCache && isHomeworkMaster(item.root)) {
        const request = { cacheRoot: deliveryCache, project: item.project, root: item.root,
          sourceRevision: entry.provenance.sourceRevision, buildId: entry.buildId,
          gitDir: join(projectsDir, item.project, '.source-lifecycle', 'git') }
        let checked
        try { checked = await readClassroomDelivery(request) }
        catch (error) {
          missing.push({ ...item, reason: `student derivation unavailable: ${error.message}; keeping the previous checked page` })
          continue
        }
        if (!checked) {
          // Do not await a Quarto render in a delivery pass. Cumulative static
          // assembly retains the previous checked page while other items move.
          startClassroomDelivery(request, log).catch(error => log(`[preview-integration] ${error.message}; keeping the previous checked homework`))
          missing.push({ ...item, reason: `student derivation pending for ${entry.provenance.sourceRevision}; keeping the previous checked page` })
          continue
        }
        deliveryOutput = checked.output
        entry = { ...entry, deliveryOutput }
      }
      let lessonOutputs = []
      if ((selection.previewRoots || []).includes(item.root) && !outputs.some(output => output.source === item.root)) {
        // Direct Preview availability does not release the lesson or its solutions.
        // Page names come from this exact retained build, never a guessed filename.
        lessonOutputs = retainedLessonOutputs(entry.deliveryOutput || entry.output, item.root)
        if (lessonOutputs.length === 0) {
          // A Preview item whose retained build has no student page (an item
          // built only as its solutions master) has nothing a student may see.
          // It is left out, not linked: linking it requires a selected page,
          // and its refusal used to stop every other item's delivery.
          missing.push({ ...item, reason: `retained build ${entry.buildId} has no student page` })
          continue
        }
      }
      // Carry the artifact just inspected, including a cross-branch reference.
      // The linker must not reread a selection which can move after preparation.
      linked.push({ ...item, branch: entry.heldOn || entry.branch, buildId: entry.buildId, ...(deliveryOutput ? { deliveryOutput } : {}) })
      artifactByRoot.set(item.root, entry)
      outputs.push(...lessonOutputs)
      if (entry.provenance?.retainedAt) retainedAts.push(entry.provenance.retainedAt)
    }
  }
  const notCarried = [...skipped, ...missing]
  for (const item of notCarried) log(`[preview-integration] skipped ${item.source || item.root}: ${item.reason}`)
  const carriedOutputs = []
  const missingOutputs = []
  for (const output of outputs) {
    const artifact = artifactByRoot.get(output?.source)
    if (artifact && hasDeclaredOutput(artifact, output)) carriedOutputs.push(output)
    else {
      missingOutputs.push({ source: output.file, reason: 'declared output missing' })
      log(`[preview-integration] not carried: ${output.file}`)
    }
  }
  const linkable = linked.filter(item => {
    const selected = outputs.filter(output => output?.source === item.root)
    return selected.length === 0 || selected.some(output => carriedOutputs.includes(output))
  })
  // Prefer a checked classroom download, then the retained build. Pending
  // homework must not replace a previous checked download with checkout bytes.
  const pendingHomework = missing.filter(item => isHomeworkMaster(item.root || '')).map(item => item.root.replace(/\.qmd$/i, ''))
  const assetSources = assets.filter(path => !pendingHomework.some(stem => path === `${dirname(stem)}/handouts/${stem.split('/').at(-1)}-handout.zip`
    || path === `${dirname(stem)}/handouts/${stem.split('/').at(-1)}-handout.pdf`)).map(path => {
    for (const item of linkable) {
      const from = retainedFile(artifactByRoot.get(item.root), path)
      if (from) return { path, from }
    }
    return { path }
  })
  return {
    spec: selection, assets: assetSources, outputs: carriedOutputs, items: linkable,
    // These are the exact immutable builds carried by this preparation, not a
    // second read of selections which may have moved while an installer waits.
    inputFingerprint: createHash('sha256').update(JSON.stringify({
      spec: selection,
      artifacts: linked.map(item => ({ ...item, sourceRevision: artifactByRoot.get(item.root).provenance.sourceRevision })),
      skipped: notCarried,
    })).digest('hex'),
    linkedMembers: linked.length, skipped: [...notCarried, ...missingOutputs],
    reason: !linked.length ? 'no member artifacts yet' : !linkable.length ? 'no declared page outputs available' : null,
    contentTime: retainedAts.length ? retainedAts.sort().at(-1) : new Date().toISOString(),
  }
}

async function copyCourseAssetsToBook(courseDir, bookDir, assets, log) {
  const skipped = []
  for (const asset of assets) {
    const rel = typeof asset === 'string' ? asset : asset.path
    const source = typeof asset === 'string' || !asset.from ? join(courseDir, rel) : asset.from
    if (!existsSync(source)) {
      const item = { source: rel, reason: 'asset missing' }
      skipped.push(item)
      log(`[preview-integration] skipped ${rel}: asset missing`)
      continue
    }
    const destination = join(bookDir, rel)
    mkdirSync(dirname(destination), { recursive: true })
    await cp(source, destination)
  }
  return skipped
}

/**
 * Run the static HTML bridge injection, ToC extraction, and missing-link scan
 * in a short-lived child OS process so unified-server's V8 heap and event loop
 * never touch the rendered course HTML strings.
 */
export function instrumentStaticHalfOffLoop(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HTML_WORKER_PATH], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let response = null
    let failure = null
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('message', message => { response = message })
    child.on('error', error => { failure = error })
    child.on('close', code => {
      if (failure) { reject(failure); return }
      if (response && response.ok === false) {
        const err = new Error(response.error?.message || 'Preview HTML worker failed')
        if (response.error?.code) err.code = response.error.code
        reject(err)
        return
      }
      if (code !== 0 || !response?.ok) {
        reject(new Error(stderr.trim() || `Preview HTML worker exited ${code} without completing`))
        return
      }
      resolve(response)
    })
    child.send(payload)
  })
}

/**
 * The static half: linked member bytes under book/, the landing rendered from
 * the current index source, its course-owned resources, and the linker's
 * manifests at the half root.
 */
export async function assembleStaticHalf({ linkedBookDir, courseDir, assets = [], staticDir, previousStaticDir = null, previousPages = null, indexText = null, log = () => {} }) {
  let carriedPages = []
  if (previousStaticDir) {
    const previous = resolve(previousStaticDir)
    const destination = resolve(staticDir)
    if (previous === destination || previous.startsWith(`${destination}${sep}`) || destination.startsWith(`${previous}${sep}`)) {
      throw new Error('Cumulative static assembly requires separate previous and staging directories')
    }
    carriedPages = previousPages ?? JSON.parse(readFileSync(join(previous, 'page-info.json'), 'utf8'))
    if (!Array.isArray(carriedPages)) throw new Error('Previous static page metadata must be an array')
    // Carry the issued publication before overlaying selected ready output.
    // Keeping its metadata too prevents preserved pages becoming orphan files.
    // Integration also runs in the writing server, whose event loop forwards
    // voice audio. Yield while carrying the full previously served tree.
    await copyTree(previous, staticDir, { dereference: true })
  }
  mkdirSync(staticDir, { recursive: true })
  const bookDir = join(staticDir, 'book')
  if (!previousStaticDir) await rm(bookDir, { recursive: true, force: true })
  mkdirSync(bookDir, { recursive: true })
  for (const entry of readdirSync(linkedBookDir)) {
    await copyTree(join(linkedBookDir, entry), join(bookDir, entry))
  }
  let skippedAssets = []
  if (assets.length) {
    if (!courseDir || !existsSync(courseDir)) throw new Error('preview integration assets require an existing courseDir')
    skippedAssets = await copyCourseAssetsToBook(courseDir, bookDir, assets, log)
  }
  const renderer = join(courseDir, 'bin', 'render-landing-page.py')
  const index = join(courseDir, 'index.qmd')
  if (!existsSync(renderer)) throw new Error(`course landing renderer is absent: ${renderer}`)
  if (!existsSync(index)) throw new Error(`course landing input is absent: ${index}`)
  let prepared = null
  let rendered
  try {
    let input = index
    if (indexText !== null) {
      if (typeof indexText !== 'string') throw new Error('Prepared index text must be a string')
      prepared = mkdtempSync(join(tmpdir(), 'tlda-prepared-index-'))
      input = join(prepared, 'index.qmd')
      writeFileSync(input, indexText)
    }
    rendered = await execFileAsync('python3', [renderer, ...(previousStaticDir ? ['--cumulative'] : []), input, staticDir], {
      cwd: courseDir,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
  } finally {
    if (prepared) rmSync(prepared, { recursive: true, force: true })
  }
  if (rendered.stdout.trim()) log(`[preview-integration] ${rendered.stdout.trim()}`)
  // The landing is the index the app reads too. Do not carry the retained
  // book index's independently rendered schedule beside it.
  writeFileSync(join(bookDir, 'index.html'), publicationRedirect('../index.html'))
  // Every delivery, first or refresh, carried page or newly selected one.
  const withheld = new Set(await withholdLeakingPages(staticDir, log))
  const linkedPages = JSON.parse(readFileSync(join(linkedBookDir, 'page-info.json'), 'utf8'))
  const selectedPages = linkedPages.map(page => page.file === 'index.html'
    ? { ...page, file: 'index.html', title: '', build: undefined }
    : { ...page, file: `book/${page.file}` }).filter(page => !withheld.has(page.file))
  const pagesByFile = new Map(carriedPages.filter(page => !withheld.has(page.file)).map(page => [page.file, page]))
  for (const page of selectedPages) pagesByFile.set(page.file, page)
  const pages = [...pagesByFile.values()]
  const { toc, missingLinks } = await instrumentStaticHalfOffLoop({ staticDir, selectedPages, pages })
  for (const href of missingLinks) log(`[preview-integration] landing link not carried: ${href}`)
  return { bookDir, pages, toc, skippedAssets, missingLinks }
}

/** Read page identity from the served publication's root metadata. */
export function readPublicationStaticPages(publicationDir) {
  const pages = JSON.parse(readFileSync(join(publicationDir, 'page-info.json'), 'utf8'))
  if (!Array.isArray(pages)) throw new Error('Publication page metadata must be an array')
  return pages.map(page => {
    if (typeof page?.file !== 'string' || !page.file.startsWith('static/')
      || !page.file.slice(7) || page.file.split('/').some(part => part === '..' || part === '')) {
      throw new Error(`Publication page is outside its static half: ${page?.file}`)
    }
    return { ...page, file: page.file.slice(7) }
  })
}

function integrationManifestEntry({ pages, spec, contentTime }) {
  const pageFiles = pages.map(page => `static/${page.file}`)
  return {
    name: 'qtm285-book',
    title: 'Prediction, Inference, and Causality I',
    mainFile: 'index.qmd',
    format: 'qmd',
    documentRoots: normalizeDocumentRoots([...(spec.documents || []), ...(spec.decks || [])]),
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

/** A content refresh updates metadata, never the installed app or its configuration. */
function updateCarriedPreviewDocument(staging, pages, contentTime) {
  if (!existsSync(join(staging, 'app.html'))) return false
  const manifest = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8'))
  const names = Object.keys(manifest.documents || {})
  if (names.length !== 1) throw new Error('The existing Preview must declare exactly one document')
  const entry = manifest.documents[names[0]]
  manifest.documents[names[0]] = { ...entry, pages: pages.length,
    pageFiles: pages.map(page => `static/${page.file}`), linkedAt: contentTime }
  writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return true
}

/**
 * Preview as an iPad home-screen app, named apart from testing's "tlda". It
 * opens on the course home, where the day's deck is chosen; scope is the whole
 * site, so course pages, decks and the Classroom app stay inside it.
 */
const PREVIEW_APP_NAME = 'tlda preview'
function previewWebManifest() {
  return { name: PREVIEW_APP_NAME, short_name: PREVIEW_APP_NAME, start_url: './static/', scope: './', display: 'standalone',
    background_color: '#d2dfe3', theme_color: '#d2dfe3',
    icons: [{ src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] }
}

/**
 * Install the app and its destination configuration on the staged tree, then
 * stamp every carried page with the publication bridge and the current App
 * control for the course its manifest declares, as the course site's pages are.
 */
/**
 * Withhold from the Preview tree every homework or exam page that carries a
 * solution block it is not declared to carry, and log each one. Publication
 * refuses such a tree outright (patchStagedTreeForDestination); the Preview
 * leaves the page out instead, so one old artifact cannot hold every other
 * page at its last delivery while still never serving the solution.
 */
export async function withholdLeakingPages(staging, log) {
  const solutionPages = await declaredSolutionPages(staging)
  const withheld = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { walk(path); continue }
      if (!/\.html?$/i.test(entry.name)) continue
      const rel = relative(staging, path).split(sep).join('/')
      if (!isHomeworkHandoutPage(rel) || solutionPages.has(rel)) continue
      try {
        assertNoSolutionLeak(readFileSync(path, 'utf8'), rel)
      } catch (error) {
        rmSync(path)
        withheld.push(rel)
        log(`[preview-integration] withheld ${rel}: ${error.message}`)
      }
    }
  }
  walk(staging)
  return withheld
}

function resolvePreviewCourseId(staging, document) {
  const carried = existsSync(join(staging, 'manifest.json'))
    ? Object.values(JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8')).documents || {})
    : []
  return document?.record?.classroomCourseId || (carried.length === 1 ? carried[0].classroomCourseId : null) || null
}

function writePreviewAppRedirects(staging, pages, courseId) {
  mkdirSync(join(staging, 'app'), { recursive: true })
  for (const page of pages) {
    const target = join(staging, 'app', page.file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, appPageRedirectStub(`app/${page.file}`, `static/${page.file}`, courseId))
  }
  if (!pages.some(page => page.file === 'book/index.html')) {
    const oldBookEntry = join(staging, 'app', 'book', 'index.html')
    mkdirSync(dirname(oldBookEntry), { recursive: true })
    writeFileSync(oldBookEntry, appPageRedirectStub('app/book/index.html', 'static/index.html', courseId))
  }
}

async function installClient({ staging, pages, distDir, configDir, publicationConfigDir = null, document, replaceClient }) {
  const courseId = resolvePreviewCourseId(staging, document)
  const record = courseId ? { ...document.record, classroomCourseId: courseId } : document.record
  const preserved = !replaceClient && updateCarriedPreviewDocument(staging, pages, record.linkedAt)
  if (!preserved) await patchStagedTreeForDestination({ staging, distDir, configDir, publicationConfigDir, document: { name: document.name, record } })
  if (courseId) {
    for (const page of pages) {
      const file = join(staging, 'static', page.file)
      if (!existsSync(file)) continue
      const html = await readFile(file, 'utf8')
      const stamped = injectHomeScreen(injectFileAppSwitch(injectPublicationBridge(html), `static/${page.file}`, courseId), `static/${page.file}`, PREVIEW_APP_NAME)
      if (stamped !== html) await writeFile(file, stamped)
    }
    const shell = join(staging, 'app.html')
    if (existsSync(shell)) await writeFile(shell, injectHomeScreen(await readFile(shell, 'utf8'), 'app.html', PREVIEW_APP_NAME))
    await writeFile(join(staging, 'manifest.webmanifest'), `${JSON.stringify(previewWebManifest(), null, 2)}\n`)
  }
  return preserved
}

function readState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {}
  } catch { return {} }
}

/**
 * The course generator's selection refusal names the linked input that is
 * absent. It is the one preparation failure reported as a block rather than a
 * crash: the input must be restored (or unlinked) by its owner; nothing here
 * may fabricate or silently skip it, and the served tree keeps serving.
 */
export function previewSelectionRefusal(error) {
  const text = [error?.message, error?.stderr, error?.stdout].filter(Boolean).join('\n')
  const match = text.match(/refusing rolling selection: linked (asset|source) is absent: ([^\s]+)/)
  return match ? { kind: match[1], missing: match[2] } : null
}

/** Record a selection refusal in integration state so status surfaces name it. */
export function recordPreviewBlocked(statePath, refusal, at = new Date().toISOString()) {
  const state = readState(statePath)
  atomicWrite(statePath, `${JSON.stringify({
    ...state,
    blockedOn: refusal.missing,
    blockedKind: refusal.kind,
    blockedAt: at,
  }, null, 2)}\n`)
}

/** Install the one bound preparation on the existing local file-host tree. */
export async function installPreparedPreview({ spec, items, outputs, assets = spec.assets || [], contentTime, skipped = [], courseDir, storeRoot,
  staticDir, distDir, configDir, publicationConfigDir, document = null, branch = 'main', replaceClient = false, log = console.log }) {
  if (!staticDir || !configDir || !publicationConfigDir) throw new Error('Bound file preview requires its served directory and both deployment configuration directories')
  const release = await lockfile.lock(staticDir, { realpath: false, stale: 120000, update: 15000, retries: { retries: 20, minTimeout: 250, maxTimeout: 2000 } })
  let work
  try {
    if (!document) {
      const current = JSON.parse(readFileSync(join(staticDir, 'manifest.json'), 'utf8'))
      const entries = Object.entries(current.documents || {})
      if (entries.length !== 1) throw new Error('The existing preview must identify exactly one carried document; no document identity was selected')
      document = { name: entries[0][0], record: entries[0][1] }
    }
    if (!document.name || !document.record) throw new Error('A bound file preview needs its existing document record')
    work = mkdtempSync(join(dirname(staticDir), '.tlda-publication-'))
    const incoming = join(work, 'incoming'), linkedBookDir = join(work, 'linked')
    // Carry issued bytes before review, including recorded-resource paths. The
    // writer never adopts an omitted destination file after this stage.
    if (existsSync(staticDir)) await copyTree(staticDir, incoming, { dereference: true })
    else mkdirSync(incoming, { recursive: true })
    const selected = items || []
    if (!selected.length) throw new Error('The prepared preview has no retained members')
    await linkBookOffLoop({ project: document.name, branch, items: selected, declaredRoots: selected.map(item => item.root), outputs,
      into: linkedBookDir, storeRoot, log })
    const reportPath = join(linkedBookDir, 'link-report.json')
    if (existsSync(reportPath)) {
      const report = JSON.parse(readFileSync(reportPath, 'utf8'))
      writeFileSync(reportPath, `${JSON.stringify({ ...report, linkedAt: contentTime }, null, 2)}\n`)
    }
    const half = await assembleStaticHalf({ linkedBookDir, courseDir, assets, staticDir: join(incoming, 'static'),
      previousStaticDir: existsSync(join(staticDir, 'static')) ? join(staticDir, 'static') : null,
      previousPages: existsSync(join(staticDir, 'static')) ? readPublicationStaticPages(staticDir) : null,
      indexText: spec.indexText, log })
    const courseId = resolvePreviewCourseId(incoming, document)
    writePreviewAppRedirects(incoming, half.pages, courseId)
    writeFileSync(join(incoming, 'index.html'), ROOT_REDIRECT)
    writeFileSync(join(incoming, 'app', 'page-info.json'), `${JSON.stringify(half.pages, null, 2)}\n`)
    writeFileSync(join(incoming, 'page-info.json'), `${JSON.stringify(half.pages.map(page => ({ ...page, file: `static/${page.file}` })), null, 2)}\n`)
    writeFileSync(join(incoming, 'toc.json'), `${JSON.stringify(half.toc, null, 2)}\n`)
    writeDocumentManifest(incoming, createCourseDocumentManifest(half.pages, 'static/'))
    await installClient({ staging: incoming, pages: half.pages, distDir, configDir, publicationConfigDir, replaceClient,
      document: { name: document.name, record: { ...document.record, pages: half.pages.length,
        pageFiles: half.pages.map(page => `static/${page.file}`), linkedAt: contentTime } } })
    const manifest = await previewManifest(incoming)
    const previous = existsSync(staticDir) ? await previewManifest(staticDir) : null
    if (previous?.rootSha256 === manifest.rootSha256) return { delivered: false, reason: 'tree unchanged', root: manifest.rootSha256 }
    await swapPreviewCopyIntoPlace({ incoming, staticDir })
    const installed = await previewManifest(staticDir)
    if (installed.rootSha256 !== manifest.rootSha256) throw new Error(`Installed preview differs from its prepared tree: ${installed.rootSha256} versus ${manifest.rootSha256}`)
    return { delivered: true, root: installed.rootSha256, files: installed.files.length, skipped: [...skipped, ...half.skippedAssets], landingLinksNotCarried: half.missingLinks }
  } finally {
    try { if (work) await rm(work, { recursive: true, force: true }) }
    finally { await release() }
  }
}

/** Explicit destinations select current-source preparation, never a receiver fallback. */
export function boundPreviewIntegrationOptions(env = process.env) {
  if (!env.TLDA_PREVIEW_SOURCE_BINDINGS && !env.TLDA_PREVIEW_PUBLICATION_DESTINATION) return {}
  const required = ['TLDA_PREVIEW_PUBLICATION_DESTINATION', 'TLDA_PREVIEW_DESTINATION', 'TLDA_STATIC_DIR']
  const absent = required.filter(key => !env[key])
  if (absent.length) throw new Error(`Bound file preview is missing ${absent.join(', ')}`)
  return {
    ...(env.TLDA_PREVIEW_SOURCE_BINDINGS
      ? { getSourceBindings: async () => JSON.parse(readFileSync(env.TLDA_PREVIEW_SOURCE_BINDINGS, 'utf8')) }
      : { getSourceFiles: readAcceptedCourseSources }),
    publishPrepared: prepared => installPreparedPreview({ ...prepared, staticDir: env.TLDA_STATIC_DIR,
      configDir: env.TLDA_PREVIEW_DESTINATION, publicationConfigDir: env.TLDA_PREVIEW_PUBLICATION_DESTINATION }),
  }
}

/** Both refresh triggers consume one generator result from the same current inputs. */
export async function readPreviewSelection({ courseDir, courseProject = 'index', getSourceBindings = null, getSourceFiles = null, getPreviewSources = null }) {
  if ([getSourceBindings, getSourceFiles, getPreviewSources].filter(Boolean).length > 1) throw new Error('Preview preparation takes one current source reader, not multiple readers')
  const sourceBindings = getSourceBindings ? await getSourceBindings() : null
  if (getSourceBindings && (!sourceBindings || typeof sourceBindings !== 'object' || Array.isArray(sourceBindings))) {
    throw new Error('Current source bindings must be an object; refusing a local-source fallback')
  }
  if (getSourceBindings) courseDir = sourceBindings?.[courseProject]?.sourceDir
  if (!courseDir) throw new Error(`Current sources contain no sourceDir for course project ${courseProject}`)
  const preview = getPreviewSources ? await getPreviewSources(courseProject) : null
  const sourceFiles = preview ? preview.sources : getSourceFiles ? await getSourceFiles() : null
  if ((getSourceFiles || getPreviewSources) && (!sourceFiles || typeof sourceFiles !== 'object' || Array.isArray(sourceFiles))) {
    throw new Error('Current accepted source bytes must be an object; refusing a local-source fallback')
  }
  const spec = await deriveCourseBookSpec(courseDir, { sourceBindings, sourceFiles })
  if (preview) {
    if (!Array.isArray(preview.previewRoots) || preview.previewRoots.some(root => typeof sourceFiles[root] !== 'string')) {
      throw new Error('Preview member roots must name current accepted source bytes')
    }
    spec.previewRoots = preview.previewRoots
    for (const root of preview.previewRoots) {
      const roots = root.startsWith('decks/') ? spec.decks : spec.documents
      if (!roots.includes(root)) roots.push(root)
    }
  }
  return { courseDir, spec }
}

const PREVIEW_WORKDIR_PREFIX = 'tlda-preview-integration-'
/**
 * A tree this mechanism created carries the suffix in its own name, from
 * creation through deletion. That is the record of management, and it is
 * deliberately NOT the lock: `proper-lockfile` registers a `signal-exit`
 * handler that `rmdirSync`s every held lock on the way out
 * (`node_modules/proper-lockfile/lib/lockfile.js`, and SIGTERM is in
 * `signal-exit`'s signal list), so a claim does not survive an ordinary
 * supervisor stop — it is liveness, not identity. A name survives SIGKILL,
 * SIGTERM, a lost supervisor and a box restart alike.
 */
export const PREVIEW_WORKDIR_MANAGED_SUFFIX = '.managed'
const PREVIEW_WORKDIR_MANAGED_NAME = new RegExp(`^${PREVIEW_WORKDIR_PREFIX}\\d+-\\d+\\${PREVIEW_WORKDIR_MANAGED_SUFFIX}$`)
/** The bare name every run used before this mechanism existed. */
const PREVIEW_WORKDIR_LEGACY_NAME = new RegExp(`^${PREVIEW_WORKDIR_PREFIX}\\d+-\\d+$`)
/** Written at creation when TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR=1. */
export const PREVIEW_WORKDIR_KEPT_MARKER = 'kept-deliberately'
/** Same staleness the state lock above uses, kept fresh by the same updater. */
export const PREVIEW_WORKDIR_STALE_MS = 120000
const PREVIEW_WORKDIR_UPDATE_MS = 15000
/** A run's liveness claim on its staging tree, beside the tree not inside it. */
export const previewWorkDirClaimPath = workDir => `${workDir}.lock`

/**
 * Take a staging directory and hold it for as long as this run lives.
 *
 * Interruption is the case that matters: a SIGKILL, a SIGTERM or a lost
 * supervisor never runs the `finally` that used to be the only cleanup, so a
 * multi-gigabyte tree is stranded. Reclaiming it later needs two different
 * facts, and they need different mechanisms because they fail differently:
 *
 * - WHETHER THIS MECHANISM OWNS THE TREE is recorded in the tree's name, which
 *   nothing can quietly undo. Every tree created here is born with the managed
 *   suffix, so a tree without it predates this mechanism and is never touched.
 * - WHETHER A RUN IS STILL WORKING IN IT is a `proper-lockfile` claim with an
 *   mtime updater, the mechanism the state lock above and
 *   `scripts/imac-role/role-client-refresh.mjs` already rely on. It is fresh
 *   while this process lives and absent or stale once it does not.
 *
 * Keeping those separate is the point. The claim cannot carry identity: its
 * library removes held locks in a `signal-exit` handler, so an ordinary
 * SIGTERM leaves the tree on disk with no claim beside it — identical, to any
 * later reader, to a tree from before this mechanism existed. Age cannot carry
 * it either: a long run, an abandoned one and a deliberately kept one are
 * indistinguishable by the `Date.now()` in the name.
 */
export async function claimPreviewWorkDir(workRoot, { log = console.log } = {}) {
  const workDir = join(workRoot,
    `${PREVIEW_WORKDIR_PREFIX}${Date.now()}-${Math.floor(Math.random() * 1e6)}${PREVIEW_WORKDIR_MANAGED_SUFFIX}`)
  // The claim is taken before the tree exists, so no tree this mechanism
  // creates is ever briefly unclaimed. `realpath: false` does not require the
  // target to exist. This matters for exclusion, not identity: nothing in this
  // subsystem serializes two sweeps over one work root, because
  // `runPreviewIntegration` locks `statePath` — which serializes only callers
  // given the same state path — while `workRoot` defaults to `tmpdir()` for
  // every run on the box and no caller overrides it.
  const release = await lockfile.lock(workDir, {
    realpath: false, stale: PREVIEW_WORKDIR_STALE_MS, update: PREVIEW_WORKDIR_UPDATE_MS,
    // A claim lost because something removed the tree should not fail delivery.
    onCompromised: error => log(`[preview-integration] staging claim on ${workDir} ended early: ${error?.message || error}`),
  })
  mkdirSync(workDir, { recursive: true })
  const kept = process.env.TLDA_PREVIEW_INTEGRATION_KEEP_WORKDIR === '1'
  // Marked at creation rather than at cleanup. The variable exists so a
  // staging tree can be retained as evidence, and an interrupted run is
  // exactly the case somebody would want to look at, so the mark cannot wait
  // for an exit path the interruption skips.
  if (kept) writeFileSync(join(workDir, PREVIEW_WORKDIR_KEPT_MARKER), `${new Date().toISOString()}\n`)
  return {
    workDir,
    /** Clears the tree unless it was kept, then ends this run's claim. */
    async release() {
      try {
        if (kept) log(`[preview-integration] work dir kept: ${workDir}`)
        else await rm(workDir, { recursive: true, force: true })
      } catch (error) {
        // Say what is on the box and what happens next, not just that a call
        // failed: the reader who meets this line is the one who does not know
        // whether gigabytes are now stranded.
        log(`[preview-integration] staging cleanup of ${workDir} failed: ${error?.message || error}.`
          + ` The tree ${existsSync(workDir) ? 'remains on disk with its managed name; the next preview integration will retry removal' : 'is now absent'}.`)
      } finally {
        await release().catch(() => {})
        await rm(previewWorkDirClaimPath(workDir), { recursive: true, force: true })
      }
    },
  }
}

/**
 * Remove the staging trees this mechanism created that no run is working in.
 *
 * Four populations live under the work root:
 *
 * 1. an active run — its tree carries the managed suffix and a fresh claim, so
 *    it is kept;
 * 2. one deliberately kept, which carries its marker — kept, and the marker is
 *    read before the claim because a kept run that has since exited leaves no
 *    live claim at all;
 * 3. one this mechanism created that no run is in — managed suffix, no live
 *    claim. REMOVED, whether it was stranded by an interruption before,
 *    during or after cleanup, because the suffix answers the only question
 *    that would otherwise be ambiguous;
 * 4. one from before this mechanism existed, which carries the bare name —
 *    KEPT AND REPORTED. A tree the old code deliberately kept and a tree the
 *    old code stranded are indistinguishable, so absence of a record is not
 *    evidence of abandonment and removing it could destroy retained evidence.
 *
 * Age is never consulted.
 *
 * Reporting, not throwing: a run that cannot reclaim an old tree should still
 * deliver the preview.
 */
export async function sweepPreviewWorkDirs(workRoot, { log = console.log } = {}) {
  const swept = []
  const unmanaged = []
  let entries
  try {
    entries = readdirSync(workRoot, { withFileTypes: true })
  } catch (error) {
    log(`[preview-integration] staging sweep read nothing under ${workRoot}: ${error?.message || error}`)
    return swept
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (PREVIEW_WORKDIR_LEGACY_NAME.test(entry.name)) {
      unmanaged.push(join(workRoot, entry.name))
      continue
    }
    const claimSuffix = '.lock'
    const claimOnly = entry.name.endsWith(claimSuffix)
      && PREVIEW_WORKDIR_MANAGED_NAME.test(entry.name.slice(0, -claimSuffix.length))
      ? join(workRoot, entry.name.slice(0, -claimSuffix.length))
      : null
    if (!PREVIEW_WORKDIR_MANAGED_NAME.test(entry.name) && !claimOnly) continue
    const workDir = claimOnly || join(workRoot, entry.name)
    try {
      // A claim whose run was killed between taking it and creating the tree
      // leaves the claim with nothing under it. Clear it once it is not live.
      if (claimOnly && existsSync(workDir)) continue
      if (!claimOnly && existsSync(join(workDir, PREVIEW_WORKDIR_KEPT_MARKER))) continue
      const live = await lockfile.check(workDir, { realpath: false, stale: PREVIEW_WORKDIR_STALE_MS })
      if (live) continue
      if (!claimOnly) {
        await rm(workDir, { recursive: true, force: true })
        swept.push(workDir)
      }
      await rm(previewWorkDirClaimPath(workDir), { recursive: true, force: true })
    } catch (error) {
      log(`[preview-integration] left staging directory ${workDir} in place: ${error?.message || error}`)
    }
  }
  if (swept.length) {
    log(`[preview-integration] reclaimed ${swept.length} staging ${swept.length === 1 ? 'directory' : 'directories'} no run is working in: ${swept.join(', ')}`)
  }
  if (unmanaged.length) {
    log(`[preview-integration] left ${unmanaged.length} staging ${unmanaged.length === 1 ? 'directory' : 'directories'} in place:`
      + ` created before this cleanup existed, so nothing records whether they were abandoned or deliberately kept.`
      + ` ${unmanaged.join(', ')}`)
  }
  return swept
}

/**
 * Link the current member artifacts, install both halves, and deliver the
 * tree when it differs from what is serving. All inputs are explicit paths
 * so the runner needs no project-store init.
 */
export async function runPreviewIntegration({
  courseDir, projectsDir, storeRoot, branch = 'main',
  staticDir, distDir, configDir, receiverUrl, secret,
  statePath, spec: preparedSpec = null,
  selectionChangeOnly = false, publishPrepared = null, appIdentity = null,
  workRoot = tmpdir(), log = console.log,
}) {
  for (const [label, dir] of [['courseDir', courseDir], ['projectsDir', projectsDir], ['storeRoot', storeRoot]]) {
    if (!dir || !existsSync(dir)) throw new Error(`preview integration requires an existing ${label}`)
  }
  mkdirSync(dirname(statePath), { recursive: true })
  const release = await lockfile.lock(statePath, { realpath: false, stale: 120000, update: 15000, retries: { retries: 20, minTimeout: 250, maxTimeout: 2000 } })
  try {
    let prepared
    try {
      prepared = await preparePreviewIntegration({ courseDir, projectsDir, storeRoot, branch, spec: preparedSpec, deliveryCache: classroomDeliveryCache(staticDir), log })
    } catch (error) {
      const refusal = previewSelectionRefusal(error)
      if (!refusal) throw error
      recordPreviewBlocked(statePath, refusal)
      log(`[preview-integration] blocked: linked ${refusal.kind} is absent: ${refusal.missing}; keeping the served tree`)
      return { delivered: false, pending: true, blockedOn: refusal.missing, reason: `linked ${refusal.kind} is absent: ${refusal.missing}`, members: 0, skipped: [] }
    }
    const state = readState(statePath)
    // The served tree is the course inputs assembled by this app with this
    // destination configuration. A declared app identity that differs from the
    // handled one reassembles and replaces the installed client and
    // configuration; a restart with neither changed still skips.
    const appFingerprint = appIdentity ? createHash('sha256').update(JSON.stringify(appIdentity)).digest('hex') : null
    const replaceClient = !!appFingerprint && state.handledAppFingerprint !== appFingerprint
    const baselineKnown = /^[a-f0-9]{64}$/.test(state.handledInputFingerprint || '')
      && /^[a-f0-9]{64}$/.test(state.rootSha256 || '')
    if (selectionChangeOnly && !baselineKnown) {
      return { delivered: false, pending: true, reason: 'input baseline unknown; explicit refresh or member publication required' }
    }
    if (selectionChangeOnly && state.handledInputFingerprint === prepared.inputFingerprint && !replaceClient) {
      return { delivered: false, reason: 'inputs unchanged' }
    }
    const result = await runLocked(prepared, state, replaceClient)
    // A negative/custom installer result is not evidence of handled inputs.
    if (result.delivered || result.reason === 'tree unchanged') {
      if (!/^[a-f0-9]{64}$/.test(result.root || '')) throw new Error('Successful preview refresh has no verified publication root')
      atomicWrite(statePath, `${JSON.stringify({
        ...state,
        rootSha256: result.root,
        ...(result.delivered ? { deliveredAt: new Date().toISOString(), members: prepared.linkedMembers } : {}),
        handledInputFingerprint: prepared.inputFingerprint,
        ...(appFingerprint ? { handledAppFingerprint: appFingerprint } : {}),
        blockedOn: undefined, blockedKind: undefined, blockedAt: undefined,
      }, null, 2)}\n`)
    }
    return result.delivered || result.reason === 'tree unchanged' ? result : { ...result, pending: true }
  } finally {
    await release().catch(() => {})
  }

  async function runLocked(prepared, state, replaceClient) {
    const { spec, assets, outputs: carriedOutputs, items: linkable, contentTime, skipped: notCarried } = prepared
    if (prepared.reason) {
      log(`[preview-integration] ${prepared.reason}; keeping the served tree`)
      return { delivered: false, reason: prepared.reason, members: 0, skipped: notCarried }
    }
    if (publishPrepared) {
      const result = await publishPrepared({ ...prepared, courseDir, projectsDir, storeRoot, staticDir, distDir, configDir, replaceClient })
      if (typeof result?.delivered !== 'boolean') throw new Error('The prepared-publication installer returned no delivery result')
      return result
    }
    let declaredEntries = null
    try { declaredEntries = declaredEntriesOfRevision(courseDir) } catch (error) {
      log(`[preview-integration] chapter levels unavailable (${error?.message || error}); linking without them`)
    }
    // Reclaim what interrupted runs stranded here before staging gigabytes more.
    await sweepPreviewWorkDirs(workRoot, { log })
    const { workDir, release: releaseWorkDir } = await claimPreviewWorkDir(workRoot, { log })
    const linkedDir = join(workDir, 'linked')
    const linkedBookDir = join(linkedDir, '_book')
    let report
    try {
      report = await linkBookOffLoop({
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
      if (existsSync(join(staticDir, 'app.html'))) {
        for (const entry of readdirSync(staticDir, { withFileTypes: true })) {
          // Content and generated entry pages are assembled below. Keep the
          // installed shell and supporting files, including its dynamic assets.
          if (['static', 'app', '.tlda-preview-manifest.json', 'index.html'].includes(entry.name)) continue
          await copyTree(join(staticDir, entry.name), join(staging, entry.name), { dereference: true })
        }
      }
      writeFileSync(join(staging, 'index.html'), ROOT_REDIRECT)
      const staticHalf = await assembleStaticHalf({
        linkedBookDir,
        courseDir,
        assets,
        staticDir: join(staging, 'static'),
        // The receiver serves exactly the tree it is sent, so a selection that
        // stops naming an issued page would withdraw it. Carry the served static
        // half, as the prepared installer does.
        previousStaticDir: existsSync(join(staticDir, 'static')) ? join(staticDir, 'static') : null,
        previousPages: existsSync(join(staticDir, 'static')) ? readPublicationStaticPages(staticDir) : null,
        indexText: spec.indexText,
        log,
      })
      // The app carries metadata and a shell, not another copy of the book.
      const integrationRecord = integrationManifestEntry({ pages: staticHalf.pages, spec, contentTime })
      const courseId = resolvePreviewCourseId(staging, { name: 'qtm285-book', record: integrationRecord })
      writePreviewAppRedirects(staging, staticHalf.pages, courseId)
      writeFileSync(join(staging, 'app', 'page-info.json'), `${JSON.stringify(staticHalf.pages, null, 2)}\n`)
      writeFileSync(join(staging, 'page-info.json'), `${JSON.stringify(staticHalf.pages.map(page => ({ ...page, file: `static/${page.file}` })), null, 2)}\n`)
      writeFileSync(join(staging, 'toc.json'), `${JSON.stringify(staticHalf.toc, null, 2)}\n`)
      writeDocumentManifest(staging, createCourseDocumentManifest(staticHalf.pages, 'static/'))
      const skipped = [...notCarried, ...staticHalf.skippedAssets]
      const clientPreserved = await installClient({ staging, pages: staticHalf.pages, distDir, configDir, replaceClient,
        document: { name: 'qtm285-book', record: integrationRecord } })
      const manifest = await previewManifest(staging)
      if (state.rootSha256 && state.rootSha256 === manifest.rootSha256) {
        const serving = await previewManifest(staticDir)
        if (serving.rootSha256 === manifest.rootSha256) {
          return { delivered: false, reason: 'tree unchanged', root: manifest.rootSha256, members: prepared.linkedMembers, skipped, landingLinksNotCarried: staticHalf.missingLinks }
        }
      }
      const sent = await sendPreviewCopy({ from: staging, url: receiverUrl, secret, manifest })
      log(`[preview-integration] delivered ${sent.files} changed file(s), root ${sent.rootSha256.slice(0, 12)}${clientPreserved ? ', installed client/config preserved' : ''}`)
      return { delivered: true, root: sent.rootSha256, files: sent.files, members: prepared.linkedMembers, skipped, landingLinksNotCarried: staticHalf.missingLinks }
    } finally {
      await releaseWorkDir()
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
export async function refreshPreviewFromIntegration(name, { distDir, getProjectsDir, getSourceBindings = null, getSourceFiles = null, publishPrepared = null, log = console.log } = {}) {
  const env = previewEnv()
  if (!env.enabled) return { triggered: false, reason: 'TLDA_PREVIEW_INTEGRATION is not set' }
  const bound = typeof getSourceBindings === 'function' || typeof getSourceFiles === 'function'
  if ((getSourceBindings !== null || getSourceFiles !== null || publishPrepared !== null) && (!bound || typeof publishPrepared !== 'function')) {
    return { triggered: false, reason: 'Bound preview requires both a current source reader and an explicit prepared-publication installer; the receiver is not a fallback' }
  }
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
    ...(!bound ? { TLDA_PREVIEW_DESTINATION: env.destination } : {}),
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
    const { courseDir, spec } = await readPreviewSelection({ courseDir: join(projectsDir, env.courseProject, 'source'),
      courseProject: env.courseProject, getSourceBindings, getSourceFiles,
      ...(!bound ? { getPreviewSources: previewCourse => readAcceptedCourseSources({ previewCourse }) } : {}) })
    // A ready→unready change still refreshes the full schedule. These are the
    // generator's consulted QMD inputs, never another publication selector.
    const memberNames = new Set((bound ? spec.sourceDependencies : [...(spec.documents || []), ...(spec.decks || [])]).map(bookItemProjectName))
    if (!memberNames.has(name)) return { triggered: false, reason: `${name} is not a book member` }
    const result = await runPreviewIntegration({
      courseDir, projectsDir, storeRoot: env.storeRoot,
      spec,
      publishPrepared: bound ? publishPrepared : null,
      staticDir: env.staticDir, distDir, configDir: env.destination,
      receiverUrl: `${env.host}/api/preview-copy`, secret: env.secret,
      statePath: env.statePath || `${env.staticDir}.integration-state.json`,
      log,
    })
    log(`[preview-integration] after ${name}: ${result.delivered ? `delivered ${result.files} file(s), root ${result.root.slice(0, 12)}` : result.reason}`
      + ` (${result.members} member(s))`)
    return { triggered: true, ...result }
  } catch (error) {
    const refusal = previewSelectionRefusal(error)
    if (refusal) recordPreviewBlocked(env.statePath || `${env.staticDir}.integration-state.json`, refusal)
    log(`[preview-integration] refresh after ${name} failed (preview keeps serving): ${error?.message || error}`)
    return { triggered: true, delivered: false, ...(refusal ? { blockedOn: refusal.missing } : {}), error: error?.message || String(error) }
  }
}

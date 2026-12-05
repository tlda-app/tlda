import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { constants, createReadStream, existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { createCourseDocumentManifest } from './course-document-manifest.mjs'
import { publishedAppRedirects } from '../../shared/publication-redirects.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'
import { readProjectDocuments } from './root-manifests.mjs'
import { decodeHtmlEntities, extractHtmlToc } from './html-toc-extractor.mjs'
import { injectPublicationBridge } from './html-injector.mjs'
import { injectFileAppSwitch } from './presentation-switch.mjs'
import { deckPageInfo } from './slides-parser.mjs'
import { markAppReaderShell } from './app-link-access.mjs'
import { assertNoWalkthrough } from '../../shared/deck-workflow.mjs'
import { assertNoSolutionLeak, isHomeworkHandoutPage } from '../../shared/solution-pages.mjs'
import { assertNoTeachingNotes, stripTeachingNotes } from '../../shared/teaching-notes-strip.mjs'
import { pageTitle } from '../../shared/page-title.mjs'
import { assertPreviewCourseDeclarationsUnchanged } from './classroom-publication-course.mjs'


/**
 * Make the copy carry the app, pointed at this destination.
 *
 * Skip's design, 2026-09-20: *"which we'd like, idk patch in a a like 'build
 * step' so as to not fuck with teh source"* — the destination's configuration is
 * written into the copy at publish time, and it is the only difference between
 * a preview page and a live one.
 *
 * THE CONFIG IS RESOLVED, NOT ASSEMBLED. `shared/config.mjs` already turns a
 * deployment directory into a complete `{database, store, licenseKey}` and
 * throws on a partial one, so the destination is declared in exactly one place
 * and a publish cannot invent a half of it. The splice matches the server's own
 * (`server/unified-server.mjs`, the reader-shell route) so a statically served
 * page and a served one differ in when the tag was written, not in what it says.
 *
 * SOURCE MAPS DO NOT GO OUT. They are 32MB of the 49MB build and they are for
 * whoever is debugging the app, not for a course site.
 */
export async function publicationDestinationConfig(configDir) {
  const previousConfigDir = process.env.TLDA_CONFIG_DIR
  const previousEnv = process.env.TLDA_ENV
  process.env.TLDA_CONFIG_DIR = resolve(configDir)
  // TLDA_ENV names an environment on the machine running this, and would pick
  // the operator's environment over the destination's own `environments.default`.
  delete process.env.TLDA_ENV
  let config
  try {
    const { resolveConfig } = await import(`../../shared/config.mjs?destination=${encodeURIComponent(configDir)}`)
    config = resolveConfig()
  } finally {
    if (previousConfigDir === undefined) delete process.env.TLDA_CONFIG_DIR
    else process.env.TLDA_CONFIG_DIR = previousConfigDir
    if (previousEnv !== undefined) process.env.TLDA_ENV = previousEnv
  }

  return config
}

/** Retarget the reviewed shell without replacing its reviewed asset bundle. */
export async function patchPublishedShellForDestination({ staging, configDir }) {
  const config = await publicationDestinationConfig(configDir)
  await patchPublishedShell(staging, config)
  return config
}

async function patchPublishedShell(staging, config, options = {}) {
  const shellSource = join(staging, 'app.html')
  await writeFile(shellSource, renderPublishedShell(await readFile(shellSource, 'utf8'), config, options))
}

/** Retarget the existing shell and its references, keeping its asset bundle. */
export function renderPublishedShell(source, config, { destinations = null } = {}) {
  const raw = source.replace(/\s*<script(?: data-tlda-publication)?>(?:window\.__TLDA_CONFIG__=|\/\*tlda-publication\*\/).*?<\/script>\s*/gs, '\n')
  let script = `window.__TLDA_CONFIG__=${JSON.stringify(config).replace(/</g, '\\u003c')}`
  if (destinations) {
    if (!Array.isArray(destinations) || destinations.length !== 2) throw new Error('Portable publication requires its explicit preview and publication configurations')
    const resolved = destinations.map(entry => {
      if (!entry?.publicationUrl || entry.pages !== 'files') throw new Error('Each portable destination must declare publicationUrl and pages: files')
      const url = new URL(entry.publicationUrl)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) throw new Error('Invalid portable publication URL base')
      return { ...entry, publicationUrl: url.href, basePath: url.pathname }
    })
    const [left, right] = resolved.map(entry => new URL(entry.publicationUrl))
    if (left.origin === right.origin && (left.pathname.startsWith(right.pathname) || right.pathname.startsWith(left.pathname))) throw new Error('Portable publication URL bases overlap')
    script = `/*tlda-publication*/(()=>{const entries=${JSON.stringify(resolved).replace(/</g, '\\u003c')};const matches=entries.filter(entry=>{const base=new URL(entry.publicationUrl);return location.origin===base.origin&&location.pathname.startsWith(base.pathname)});if(matches.length!==1)throw new Error('This URL is not a declared publication destination');window.__TLDA_CONFIG__=matches[0]})()`
  }
  const tag = `<script${destinations ? ' data-tlda-publication' : ''}>${script}</script>`
  const withConfig = raw.includes('<script type="module"')
    ? raw.replace('<script type="module"', `${tag}\n    <script type="module"`)
    : raw.replace('</head>', `${tag}\n</head>`)
  const readerBase = config.pages === 'files' ? destinations ? './' : config.basePath || '/' : config.store.http
  return markAppReaderShell(rebaseShellAssets(withConfig, destinations ? './' : config.basePath), config.pages, readerBase, destinations || [config])
}

/**
 * The course's own record of handouts it publishes with their solutions in:
 * `publish-allow-solutions.txt` at the root of the published site. The course
 * workflow gate reads it with `publish_guard.read_allowlist`, and this keeps
 * that grammar exactly: one path per line, anything after `#` ignored, blank
 * lines skipped. Its paths are relative to the gate's site directory,
 * `static/`, so each names exactly one staged page under `static/`.
 */
async function allowlistedSolutionPages(staging) {
  let text
  try { text = await readFile(join(staging, 'publish-allow-solutions.txt'), 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return text.split(/\r\n|\r|\n/)
    .map(line => line.split('#', 1)[0].trim())
    .filter(Boolean)
    .map(entry => `static/${entry}`)
}

/**
 * The staged pages that may carry a solution block, as staging-relative paths:
 * those a `page-info.json` in the tree declares as solutions, whose serving is
 * gated by the classroom, and those the course's solutions allowlist names.
 */
export async function declaredSolutionPages(staging) {
  const declared = new Set(await allowlistedSolutionPages(staging))
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'site_libs' && !entry.name.endsWith('_files')) await walk(path)
      } else if (entry.name === 'page-info.json') {
        let pages
        try { pages = JSON.parse(await readFile(path, 'utf8')) } catch { continue }
        if (!Array.isArray(pages)) continue
        const base = relative(staging, dir).split(sep).filter(Boolean).join('/')
        for (const page of pages) {
          if (page?.variant === 'solutions' && typeof page.file === 'string') declared.add(base ? `${base}/${page.file}` : page.file)
        }
      }
    }
  }
  await walk(staging)
  return declared
}

export async function patchStagedTreeForDestination({ staging, distDir, configDir, publicationConfigDir = null, document = null, frontend }) {
  const solutionPages = await declaredSolutionPages(staging)
  async function checkPages(dir, inVendorDir = false) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        const vendor = inVendorDir || entry.name === 'site_libs' || entry.name.endsWith('_files') || entry.name === 'handoff'
        await checkPages(path, vendor)
      } else if (/\.html?$/i.test(entry.name)) {
        const html = await readFile(path, 'utf8')
        assertNoWalkthrough(html)
        const rel = relative(staging, path).split(sep).join('/')
        if (!inVendorDir) assertNoTeachingNotes(html, rel)
        // A homework or exam handout never goes out carrying a solution block.
        if (isHomeworkHandoutPage(rel) && !solutionPages.has(rel)) assertNoSolutionLeak(html, rel)
      }
    }
  }
  await checkPages(staging)
  const config = await publicationDestinationConfig(configDir)
  const destinations = publicationConfigDir ? [config, await publicationDestinationConfig(publicationConfigDir)] : null
  const declared = (destinations || [config]).map(destination => destination.frontend || 'tlda')
  if (new Set(declared).size !== 1) throw new Error('Portable destinations must declare the same frontend; one copy carries one shell')
  if (frontend && (destinations || [config]).some(destination => destination.frontend && destination.frontend !== frontend))
    throw new Error('The requested frontend conflicts with the destination declaration')
  frontend ??= declared[0]
  // Validate the same shell's exact destinations before copying any bytes.
  if (destinations) renderPublishedShell('<head></head>', config, { destinations })
  if (!['tlda', 'classroom'].includes(frontend)) throw new Error('Frontend must be tlda or classroom')
  const shellFile = frontend === 'classroom' ? 'classroom.html' : 'index.html'
  const shellSource = join(distDir, shellFile)
  if (!existsSync(shellSource)) {
    throw new Error(`${distDir} holds no ${shellFile}, so the selected ${frontend} frontend cannot be prepared — run the client build first`)
  }
  await cp(distDir, staging, {
    recursive: true,
    // OS METADATA DOES NOT GO OUT. Vite copies public/ over dist wholesale,
    // so public/.DS_Store would ride into every copy and trip the downstream
    // dot-entry refusal. Basename match: nested instances excluded too.
    filter: source => !['index.html', 'classroom.html'].some(file => source.endsWith(`${sep}${file}`)) && !/\.map(?:\.(?:gz|br))?$/.test(source)
      && basename(source) !== '.DS_Store',
  })

  await cp(shellSource, join(staging, 'app.html'))
  await patchPublishedShell(staging, config, { destinations })

  // A copy whose pages are files needs the list of them as a file too. The
  // server answers `/docs/manifest.json` by walking its projects directory;
  // there is nothing to walk here, so the publish writes what it already knows
  // about the one document it is publishing. One document, because the copy is
  // flat -- every page sits at the root, which is the URL a student's link
  // points at, so two documents in one copy would be two documents at one
  // address.
  if (config.pages === 'files') {
    if (!document?.name || !document?.record) {
      throw new Error(
        `${configDir} declares pages: files, so the copy needs a manifest naming the document it carries, and this publish was given none. ` +
        'Nothing was written.',
      )
    }
    // THE ENTRY IS THE WHOLE DOCUMENT RECORD, not a trimmed listing. On a server
    // the manifest lists documents and a second call fetches the one you opened;
    // a trimmed entry handed to the loader in its place is missing fields the
    // loader needs -- `targets` for a LaTeX document is the known one -- and the
    // failure is a broken layout rather than an error. A file server has no
    // second call to make, so the file carries what that call would have said.
    const { basePath: _derivedByTheClient, ...entry } = document.record
    await writeFile(join(staging, 'manifest.json'), `${JSON.stringify({ documents: { [document.name]: entry } }, null, 2)}\n`)
  }
  return { config, shell: 'app.html', manifest: config.pages === 'files' }
}

function rebaseShellAssets(html, basePath) {
  const references = [...html.matchAll(/\b(?:src|href)\s*=\s*(["'])([^"']*)\1/gi)]
    .map(match => match[2])
  const assetReference = references.find(reference => reference.includes('/assets/') || reference.startsWith('assets/'))
  const assetSegment = assetReference?.indexOf('assets/') ?? -1
  const buildBase = assetSegment === -1 ? '/' : assetReference.slice(0, assetSegment)
  const destinationBase = basePath || '/'
  if (buildBase === destinationBase) return html

  return html.replace(
    /(\b(?:src|href)\s*=\s*)(["'])([^"']*)\2/gi,
    (whole, attribute, quote, reference) => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference) && reference.startsWith(buildBase)
      ? `${attribute}${quote}${destinationBase}${reference.slice(buildBase.length)}${quote}`
      : whole,
  )
}

/**
 * Put a copy of what this box just built where this box serves previews.
 *
 * The whole transport problem disappears when the box that builds is the box
 * that serves: no inventory, no hashes, no fetch that a reader-shell route can
 * intercept. The output directory IS the artifact, on the same filesystem.
 *
 * WHAT A COPY IS, MINIMALLY: the build's own output at the root, plus the
 * application and one shell carrying this destination's config. The loader asks
 * for `document-manifest.json` and `page-info.json` at the base path, and the
 * build already wrote both at the output root, so nothing has to be assembled
 * or rewritten -- the paths inside them already say where their pages are.
 *
 * SWAPPED, NOT WRITTEN OVER. A copy assembled in place is served half-finished
 * for as long as it takes to assemble, and a build is not a moment.
 */
export async function assemblePreviewCopy({ outputDir, into, distDir, configDir, document, frontend }) {
  if (!existsSync(outputDir)) {
    throw new Error(`there is no build output at ${outputDir} to copy, so nothing was put in front of the preview`)
  }
  await rm(into, { recursive: true, force: true })
  await mkdir(dirname(into), { recursive: true })
  // Dereferenced, because the preview manifest below skips symlinks: a
  // staged link would vanish from the manifest while its bytes serve. A
  // tree with no links copies identically either way.
  await cp(outputDir, into, { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE })
  return patchStagedTreeForDestination({ staging: into, distDir, configDir, document, frontend })
}

/** Carry an assignment's existing identity-rendered solutions as one file copy. */
export async function assembleAssignmentPreviewCopy({ outputDir, into, distDir, configDir, document, assignment }) {
  const pages = JSON.parse(await readFile(join(outputDir, 'page-info.json'), 'utf8'))
  const root = document?.record?.mainFile
  // The HTML root's own manifest; output built before per-root manifests has
  // only the project's, read as that root's.
  const documents = readProjectDocuments(outputDir)
  const manifest = (documents.find(entry => entry.root === root) || (documents.length === 1 ? documents[0] : null))?.manifest
  if (!manifest) throw new Error(`Assignment ${assignment?.id ?? '(absent)'}: ${document?.name} has no built manifest for ${root}; built roots ${JSON.stringify(documents.map(entry => entry.root))}. Nothing was prepared.`)
  if (!document?.name || document.record?.name !== document.name
    || assignment?.solutionsDocKey !== document.name || assignment.bookPageFile !== root) {
    throw new Error(`Assignment ${assignment?.id ?? '(absent)'} declares ${assignment?.solutionsDocKey}/${assignment?.bookPageFile}; `
      + `the supplied project is ${document?.name} (${document?.record?.name}) with HTML root ${root}. Nothing was prepared.`)
  }
  if (manifest.source?.format !== 'html' || manifest.source.renderer !== 'identity' || manifest.source.root !== root
    || document.record.sourceFormat !== 'html' || document.record.renderer !== 'identity'
    || !Array.isArray(pages) || pages.length !== 1 || pages[0].file !== root
    || manifest.pages?.length !== 1 || manifest.pages[0].file !== root) {
    throw new Error(`Assignment ${assignment.id} requires its one-page HTML/identity artifact at ${root}; `
      + `project format/renderer=${document.record.sourceFormat}/${document.record.renderer}, `
      + `manifest source=${JSON.stringify(manifest.source)}, page-info files=${JSON.stringify(pages?.map?.(page => page.file))}, `
      + `manifest files=${JSON.stringify(manifest.pages?.map?.(page => page.file))}. Nothing was prepared.`)
  }
  // The assignment supplies the variant; this project's actual HTML source
  // supplies the source identity. No QMD render provenance is inferred.
  const association = { variant: 'solutions', source: { type: 'project-source', format: 'html', file: root } }
  const associatedPages = pages.map(page => ({ ...page, ...association }))
  const result = await assemblePreviewCopy({ outputDir, into, distDir, configDir,
    document: { name: document.name, record: { ...document.record, pageInfo: associatedPages } } })
  await writeFile(join(into, 'page-info.json'), `${JSON.stringify(associatedPages, null, 2)}\n`)
  writeDocumentManifest(into, { ...manifest, pages: manifest.pages.map(page => ({ ...page, ...association })) })
  await writeFile(join(into, 'toc.json'), `${JSON.stringify(extractHtmlToc(into, associatedPages), null, 2)}\n`)
  return { ...result, project: document.name, page: root }
}

/**
 * Fill in what a published deck entry needs to open as a deck.
 *
 * A deck entry needs more than `variant`. The viewer treats a book deck as a
 * deck only when the entry also carries `map` (htmlLoader's isBookDeck), and
 * the navigator needs the slide address space to pan across -- without `slides`
 * the routed deck has no layout and deckFileInView answers null. Both come from
 * `deckPageInfo`, the same reader a deck build uses to write its own
 * page-info, so the published copy repeats the build's answer instead of adding
 * a second one. It also supplies the deck's authored width and height, which
 * the 1041x1000 default was silently overwriting.
 *
 * `map` is the entry's own file. Which chapter a deck belongs to is the book
 * builder's statement and is not recoverable from the published bytes, so each
 * deck gets a map of its own -- what an unpaired book member takes anyway.
 */
async function enrichPublishedDeckPage(root, page, knownHtml = null) {
  const info = deckPageInfo(knownHtml ?? await readFile(join(root, page.file), 'utf8'), page.file)
  return { ...page, ...info, title: page.title || info.title, variant: 'slides', map: page.map || page.file }
}

const BOOK_MANIFEST = 'static/book/tlda-manifest.json'

const isRevealDeck = html => /<div\b[^>]*\bclass=["'][^"']*\breveal\b[^"']*["']/i.test(html)

/** Reader metadata comes from the publication's actual files, never a render twin. */
async function readPublishedSitePages(root, files) {
  const manifest = JSON.parse(await readFile(join(root, 'static/book/tlda-manifest.json'), 'utf8'))
  if (manifest.version !== 1 || manifest.kind !== 'tlda' || !Array.isArray(manifest.pages) || !manifest.pages.length) {
    throw new Error('The published site has no existing version-1 book page manifest')
  }
  const pages = manifest.pages.map(page => {
    if (typeof page.file !== 'string' || page.file.startsWith('/') || /[\\\0]/.test(page.file)
      || page.file.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Published page escapes its book directory')
    return { width: 1041, height: 1000, ...page, file: `static/book/${page.file}` }
  })
  if (new Set(pages.map(page => page.file)).size !== pages.length) throw new Error('The published page manifest has duplicate file identities')
  const available = [], skipped = []
  const index = await readFile(join(root, 'static/index.html'), 'utf8')
  available.push({ width: 1041, height: 1000, file: 'static/index.html',
    title: decodeHtmlEntities(index.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '') })
  for (const page of pages) {
    try {
      if (!(await lstat(join(root, page.file))).isFile()) throw new Error(`Published page is not an ordinary file: ${page.file}`)
      // Same deck treatment as the scanned pages below, and for the same
      // reason: the book manifest states that an entry is a deck, but carries
      // neither the slide address space the navigator pans across nor the
      // deck's authored size. Both come from the published deck's own bytes,
      // through the reader a deck build uses. See the note on the scan.
      available.push(page.variant === 'slides'
        ? await enrichPublishedDeckPage(root, page)
        : page)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      skipped.push({ file: page.file, reason: 'existing publication manifest names an absent file' })
    }
  }
  const listed = new Set(available.map(page => page.file))
  for (const file of files) {
    if (!file.startsWith('static/') || !/\.html$/i.test(file) || listed.has(file)) continue
    if (!(await lstat(join(root, file))).isFile()) throw new Error(`Published page is not an ordinary file: ${file}`)
    const html = await readFile(join(root, file), 'utf8')
    if (!/<meta\b[^>]*\bname=["']generator["'][^>]*\bcontent=["']quarto-/i.test(html)) continue
    const slides = isRevealDeck(html)
    // The page's own title block, as a book member is titled: the `<title>`
    // tag carries the chapter number and the book's name.
    const title = pageTitle(html, file.replace(/^static\/(?:book\/)?/, ''))
    available.push(slides
      ? await enrichPublishedDeckPage(root, { width: 1041, height: 1000, file, title }, html)
      : { width: 1041, height: 1000, file, title })
  }
  return { available, skipped }
}

function siteAppRedirects(root, pages, courseId) {
  return publishedAppRedirects(pages.map(page => page.file), {
    courseId,
    hasStaticIndex: existsSync(join(root, 'static/index.html')),
    hasBookIndex: existsSync(join(root, 'static/book/index.html')),
  })
}

async function writePublishedSiteReader(root, document, courseId, pages) {
  if (!document?.name || !document.record) throw new Error('Published-site reader requires its existing document record')
  if (typeof courseId !== 'string' || !courseId.trim()) throw new Error('Published-site reader requires its explicit classroom courseId')
  const updated = { name: document.name, record: { ...document.record, classroomCourseId: courseId,
    pages: pages.length, pageFiles: pages.map(page => page.file) } }
  await writeFile(join(root, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  writeDocumentManifest(root, createCourseDocumentManifest(pages, ''))
  await writeFile(join(root, 'toc.json'), `${JSON.stringify(extractHtmlToc(root, pages), null, 2)}\n`)
  await writeFile(join(root, 'manifest.json'), `${JSON.stringify({ documents: { [updated.name]: updated.record } }, null, 2)}\n`)
  const redirects = siteAppRedirects(root, pages, courseId)
  for (const [appFile, stub] of redirects) {
    const target = join(root, appFile)
    const current = existsSync(target) ? await readFile(target, 'utf8') : null
    if (current !== stub) {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, stub)
    }
  }
  return updated
}

async function decoratePublishedSitePages(root, pages, courseId) {
  for (const page of pages) {
    const file = join(root, page.file)
    const html = await readFile(file, 'utf8')
    const bridged = injectFileAppSwitch(injectPublicationBridge(html), page.file, courseId)
    const { html: updated } = stripTeachingNotes(bridged)
    assertNoWalkthrough(updated)
    assertNoTeachingNotes(updated, page.file)
    if (updated !== html) await writeFile(file, updated)
  }
}

/**
 * Rewrite the posted book manifest so each member is titled by its own posted
 * page and, given the book's declared entries, so its membership and order
 * are the current `book.chapters` rather than whatever the last full render
 * left. `entries` is `declaredEntriesOfRevision`'s answer: `{ path }` per
 * declared `.qmd`, in declaration order.
 *
 * Titles are always re-read from the posted pages by the extension's rule
 * (`shared/page-title.mjs`), never carried over: a title a render once got
 * wrong would otherwise stay wrong through every later post.
 *
 * With entries, a declared root is listed when its page is posted
 * (`static/book/<root>.html`), with any other pages the existing manifest
 * attributes to the same source (a homework's solutions page) beside it in
 * their existing order. A declared root with no posted page is left out, and
 * a posted page no root declares is no longer a member: it stays on the site,
 * reachable by its link, outside the book's order. Without entries the order
 * and membership stay as they were.
 *
 * A deck that opts into a reading view is published with that view as its
 * chapter: the course publisher places the reader's rendered tree under
 * `static/book/readers/`, so a root's reading page is `readers/<root>.html`.
 * When it is posted, it is the root's entry, titled by its own title block,
 * and the deck's page is left out of the order. The deck page stays on the
 * site, linked from the reading page, like any page outside the order.
 */
async function writeBookManifest(root, entries = null) {
  const path = join(root, BOOK_MANIFEST)
  if (!existsSync(path)) return
  const existing = JSON.parse(await readFile(path, 'utf8'))
  const previous = Array.isArray(existing?.pages) ? existing.pages : []
  const pages = []
  const listed = new Set()
  const add = async (file, sourceFile) => {
    if (listed.has(file)) return
    const kept = previous.find(page => page?.file === file)
    const posted = join(root, 'static/book', file)
    if (!existsSync(posted)) {
      // Not posted: an old entry stays as it was (the reader skips it); a
      // declared root with no page is not listed.
      if (kept && !entries) { listed.add(file); pages.push(kept) }
      return
    }
    listed.add(file)
    const html = await readFile(posted, 'utf8')
    // A deck is marked as one, so the reader gives it the same deck treatment
    // a page found by the scan gets (`readPublishedSitePages`).
    pages.push({
      ...(kept || { file, ...(isRevealDeck(html) ? { variant: 'slides' } : {}), source: { type: 'project-source', format: 'qmd', file: sourceFile } }),
      title: pageTitle(html, file),
    })
  }
  if (entries) {
    for (const { path: sourceFile } of entries) {
      const own = sourceFile.replace(/\.qmd$/i, '.html')
      const reader = `readers/${own}`
      if (existsSync(join(root, 'static/book', reader))) {
        await add(reader, sourceFile)
        listed.add(own)
      } else {
        await add(own, sourceFile)
      }
      for (const page of previous) {
        if (page?.source?.file === sourceFile && typeof page.file === 'string') await add(page.file, sourceFile)
      }
    }
    if (!pages.length) throw new Error(`None of the book's ${entries.length} declared entries has a posted page under static/book; ${BOOK_MANIFEST} left as it was`)
  } else {
    for (const page of previous) if (typeof page?.file === 'string') await add(page.file, page.source?.file)
  }
  const text = `${JSON.stringify({ ...existing, pages }, null, 2)}\n`
  if (text !== await readFile(path, 'utf8')) await writeFile(path, text)
}

/**
 * The normal per-item publisher calls the SAME metadata/link step after
 * placement. It first rewrites the posted book manifest (`writeBookManifest`):
 * titles from the posted pages always, and the book's order when its declared
 * entries are given.
 */
export async function refreshPublishedSiteReader(siteDir, { decorateFiles = null, bookEntries = null } = {}) {
  const root = resolve(siteDir)
  if (!existsSync(join(root, 'app.html'))) return { files: [], pages: 0, skipped: [] }
  const manifestBefore = existsSync(join(root, BOOK_MANIFEST)) ? await readFile(join(root, BOOK_MANIFEST), 'utf8') : null
  await writeBookManifest(root, bookEntries)
  const manifestChanged = manifestBefore !== (existsSync(join(root, BOOK_MANIFEST)) ? await readFile(join(root, BOOK_MANIFEST), 'utf8') : null)
  const current = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  const entries = Object.entries(current.documents || {})
  if (entries.length !== 1) throw new Error('Published-site reader must name exactly one existing document')
  const document = { name: entries[0][0], record: entries[0][1] }
  const courseId = document.record.classroomCourseId
  if (typeof courseId !== 'string' || !courseId.trim()) throw new Error('Installed app reader has no declared classroomCourseId; nothing refreshed')
  const { stdout } = await promisify(execFile)('git', ['-C', root, 'ls-files', '-z', '--', 'static'], { maxBuffer: 16 * 1024 * 1024 })
  const { available, skipped } = await readPublishedSitePages(root, stdout.split('\0').filter(Boolean))
  const redirects = siteAppRedirects(root, available, courseId)
  const candidates = ['page-info.json', 'document-manifest.json', 'toc.json', 'manifest.json', ...redirects.keys(), ...available.map(page => page.file)]
  const digest = async file => existsSync(join(root, file)) ? createHash('sha256').update(await readFile(join(root, file))).digest('hex') : null
  const before = new Map(await Promise.all(candidates.map(async file => [file, await digest(file)])))
  await decoratePublishedSitePages(root, decorateFiles === null ? available
    : available.filter(page => decorateFiles.includes(page.file)), courseId)
  await writePublishedSiteReader(root, document, courseId, available)
  const changed = await Promise.all(candidates.map(async file => before.get(file) !== await digest(file) ? file : null))
  return { files: [...(manifestChanged ? [BOOK_MANIFEST] : []), ...changed.filter(Boolean)], pages: available.length, skipped }
}

/** Prepare already-published bytes through the ordinary file-copy pipeline. */
export async function assemblePublishedSitePreview({ siteDir, into, distDir, configDir, document, courseId, requiredPages = [], frontend }) {
  if (typeof courseId !== 'string' || !courseId.trim()) throw new Error('Published-site preview requires its explicit classroom courseId')
  const site = resolve(siteDir), target = resolve(into)
  if (target === site || target.startsWith(`${site}${sep}`) || site.startsWith(`${target}${sep}`)) {
    throw new Error('Published-site preparation requires a separate output directory')
  }
  await mkdir(dirname(target), { recursive: true })
  const work = await mkdtemp(join(dirname(target), '.published-site-'))
  try {
    // Copy the existing publication's tracked paths, including the explicitly
    // reviewed working manifest. Never carry .git or unrelated local files.
    const { stdout } = await promisify(execFile)('git', ['-C', site, 'ls-files', '-z'], { maxBuffer: 16 * 1024 * 1024 })
    const baseline = new Map()
    for (const file of stdout.split('\0').filter(Boolean)) {
      const source = join(site, file)
      if (!(await lstat(source)).isFile()) throw new Error(`Published input is not an ordinary file: ${file}`)
      await mkdir(dirname(join(work, file)), { recursive: true })
      await cp(source, join(work, file), { mode: constants.COPYFILE_FICLONE })
      baseline.set(file, createHash('sha256').update(await readFile(join(work, file))).digest('hex'))
    }
    const { available, skipped } = await readPublishedSitePages(work, baseline.keys())
    for (const required of requiredPages) {
      if (!available.some(page => page.file === required.file)) throw new Error(`Required published page has no available metadata: ${required.file}`)
      if (required.sha256 && baseline.get(required.file) !== required.sha256) throw new Error(`Required published page differs from its accepted SHA256: ${required.file}`)
    }
    // Strip/bridge public pages in work before client assembly runs the clean-page gate.
    await decoratePublishedSitePages(work, available, courseId)
    for (const page of available) {
      baseline.set(page.file, createHash('sha256').update(await readFile(join(work, page.file))).digest('hex'))
    }
    const updatedDocument = await writePublishedSiteReader(work, document, courseId, available)
    const redirects = siteAppRedirects(work, available, courseId)
    const result = await assemblePreviewCopy({ outputDir: work, into: target, distDir, configDir,
      document: updatedDocument, frontend })
    const generated = new Set(['app.html', 'page-info.json', 'document-manifest.json', 'toc.json', 'manifest.json', ...redirects.keys()])
    for (const [file, expected] of baseline) {
      if (generated.has(file)) continue
      const actual = createHash('sha256').update(await readFile(join(target, file))).digest('hex')
      if (actual !== expected) throw new Error(`Client assembly changed an accepted publication file: ${file}`)
    }
    return { ...result, pages: available.length, skipped, inventory: await previewManifest(target) }
  } finally { await rm(work, { recursive: true, force: true }) }
}

/**
 * Put an assembled copy in front of whatever is serving it.
 *
 * SWAPPED, NOT WRITTEN OVER. A copy assembled in place is served
 * half-finished for as long as it takes to assemble, and a build is not a
 * moment. The same reason a transfer unpacks beside the served directory.
 */
export async function swapPreviewCopyIntoPlace({ incoming, staticDir, renameImpl = rename }) {
  assertPreviewCourseDeclarationsUnchanged(staticDir, incoming)
  const previous = `${staticDir}.previous`
  await rm(previous, { recursive: true, force: true })
  const hadStatic = existsSync(staticDir)
  if (hadStatic) await renameImpl(staticDir, previous)
  try {
    await renameImpl(incoming, staticDir)
  } catch (error) {
    if (hadStatic && existsSync(previous) && !existsSync(staticDir)) {
      try {
        await renameImpl(previous, staticDir)
      } catch (restoreError) {
        error.message = `${error.message}; restoring the previous preview failed: ${restoreError.message}`
      }
    }
    throw error
  }
  await rm(previous, { recursive: true, force: true })
  return staticDir
}

/**
 * Put a copy of what this box just built where this box serves previews.
 *
 * The same-box case, kept because it is the one a single-box deployment wants
 * and because it is what the remote case does either side of the wire.
 */
export async function copyBuildOutputToPreview({ outputDir, staticDir, distDir, configDir, document }) {
  const incoming = `${staticDir}.incoming`
  const patched = await assemblePreviewCopy({ outputDir, into: incoming, distDir, configDir, document })
  await swapPreviewCopyIntoPlace({ incoming, staticDir })
  return { staticDir, store: patched.config.store.ws, licensed: Boolean(patched.config.licenseKey) }
}

/**
 * Send an assembled copy to the host that serves it.
 *
 * It is copying files between two servers. The only reasons it is not `scp`
 * are that neither box runs an sshd and the server has no Fly credential, so
 * it goes the way this app already reaches its peers: a POST over Fly's
 * private network, the same route the build executor uses.
 *
 * THE RECEIVER REPORTS ITS MANIFEST FIRST. The request then contains the
 * complete new manifest and only the blobs whose hashes are absent or changed.
 * The receiver carries unchanged files forward in an incoming release, checks
 * every file and the manifest root, and swaps only that complete release.
 */
const PREVIEW_MANIFEST = '.tlda-preview-manifest.json'

async function listPreviewFiles(root, current = '') {
  if (!existsSync(root)) return []
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    const name = current ? `${current}/${entry.name}` : entry.name
    if (name === PREVIEW_MANIFEST) continue
    if (entry.isDirectory()) files.push(...await listPreviewFiles(path, name))
    else if (entry.isFile() && !entry.isSymbolicLink()) {
      const bytes = await readFile(path)
      files.push({ path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
    }
  }
  return files
}

export async function previewManifest(root) {
  const files = (await listPreviewFiles(root)).sort((a, b) => a.path.localeCompare(b.path))
  const rootSha256 = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  return { version: 1, files, rootSha256 }
}

async function readRemoteManifest(url, secret, fetchImpl) {
  const response = await fetchImpl(`${url.replace(/\/$/, '')}/manifest`, {
    headers: { 'x-tlda-preview-copy': secret },
  })
  const body = await response.text()
  if (!response.ok) throw new Error(`${url} refused the preview manifest with ${response.status}: ${body.slice(0, 300) || '(no body)'}`)
  try { return JSON.parse(body) } catch { throw new Error(`${url} returned an invalid preview manifest`) }
}

function tarArchive(from, archive, spawnImpl) {
  const tar = spawnImpl('tar', ['czf', archive, '-C', from, '.'], { stdio: ['ignore', 'ignore', 'pipe'] })
  let said = ''
  return new Promise((resolve, reject) => {
    tar.stderr.on('data', chunk => { said += chunk })
    tar.on('error', reject)
    tar.on('close', code => code === 0
      ? resolve()
      : reject(new Error(`tar exited ${code} packing ${from}${said.trim() ? `: ${said.trim()}` : ''}`)))
  })
}

/**
 * Send only blobs whose hashes differ from the receiver's current tree.
 * A caller that already hashed its private staging tree may carry that exact
 * manifest through; the staging tree must remain unchanged until delivery.
 * The receiver still verifies every byte before switching the served tree.
 */
export async function sendPreviewCopy({ from, url, secret, manifest = null, fetchImpl = fetch, spawnImpl = spawn }) {
  manifest ??= await previewManifest(from)
  const previous = await readRemoteManifest(url, secret, fetchImpl)
  const previousFiles = new Map((Array.isArray(previous?.files) ? previous.files : []).map(file => [file.path, file.sha256]))
  const changed = manifest.files.filter(file => previousFiles.get(file.path) !== file.sha256).map(file => file.path)
  const payload = await mkdtemp(join(tmpdir(), 'tlda-preview-payload-'))
  try {
    await writeFile(join(payload, PREVIEW_MANIFEST), `${JSON.stringify(manifest)}\n`)
    for (const path of changed) {
      const target = join(payload, path)
      await mkdir(dirname(target), { recursive: true })
      await cp(join(from, path), target)
    }
    const archive = `${payload}.tgz`
    await tarArchive(payload, archive, spawnImpl)
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/gzip',
        'x-tlda-preview-copy': secret,
        'x-tlda-preview-copy-root': manifest.rootSha256,
      },
      body: createReadStream(archive),
      duplex: 'half',
    })
    const body = await response.text()
    if (!response.ok) throw new Error(`${url} refused the preview copy with ${response.status}: ${body.slice(0, 300) || '(no body)'}`)
    return { files: changed.length, rootSha256: manifest.rootSha256, said: body.slice(0, 300) }
  } finally {
    await rm(payload, { recursive: true, force: true })
    await rm(`${payload}.tgz`, { force: true })
  }
}

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import { describeArtifactMiss, listArtifacts, resolveArtifact } from './build-artifacts.mjs'
import { extractHtmlToc } from './html-toc-extractor.mjs'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'
import { resolveContainedPath } from './path-containment.mjs'

// The app's page size for rendered HTML, matching `format-builders.mjs`'s html
// path. A book's pages are HTML pages and are measured the same way.
// Narrowest page whose gutter schedule yields the 799px published article:
// 799 + 2x121 floor. Measured, not chosen: the embed showed 698 at 800 wide.
const HTML_PAGE_WIDTH = 1041
const HTML_PAGE_HEIGHT = 1000

/** Run the same linker without blocking an application's relay event loop. */
export function linkBookOffLoop({ log = console.log, ...options }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./book-link-worker.mjs', import.meta.url), { workerData: options })
    let response = null
    let failure = null
    worker.on('message', message => { response = message })
    worker.on('error', error => { failure = error })
    worker.on('exit', code => {
      if (failure) { reject(failure); return }
      if (code !== 0 || !response) {
        reject(new Error(`Book linker exited ${code} without a completed report`))
        return
      }
      try {
        for (const line of response.logs) log(line)
        if (response.error) throw response.error
        resolve(response.report)
      } catch (error) { reject(error) }
    })
  })
}

/**
 * Assemble the retained artifacts into the book. Cheap, and stupid.
 *
 * Skip's model: *"Linking is cheap and should remain stupid… Given the
 * currently selected artifact for every root… Relinking the entire book after
 * every relevant build is fine."* And the rule that keeps it honest:
 * **"Linking must never cause compilation."**
 *
 * So this reads. It copies each selected artifact's output into the tree and
 * writes a table of contents over what it found. It does not render, does not
 * decide what needs rendering, does not consult a change set, and does not
 * know what a live root is. If a root has no retained artifact it gets a
 * visibly unbuilt entry — Skip, on a branch where only one chapter is live:
 * *"everything but that chapter would be frozen. linked in a technical sense
 * but not rebuilt ever."*
 *
 * It assembles into the build instance's `output/`, which is the handoff the
 * ordinary publication already expects: `applyIncrementalItem` takes each
 * replaced item by the same relative name in both trees, and `output` is in
 * `PUBLISH_REPLACED_ITEMS`. So the ASSEMBLED book is what crosses the
 * transaction, never one root's raw render — which is what stops a partial
 * state ever being live.
 */
export function linkBook({ project, branch = 'main', declaredRoots = [], declaredEntries = null, sourceRoles = null, outputs = null, into, storeRoot = null, items = null, log = console.log }) {
  if (!project || !into) throw new Error('linkBook requires project and into')
  // A ROOT WHOSE COMPILED BYTES ARE GONE LINKS AS UNBUILT, which is the
  // behaviour already below for a root with no artifact at all: an entry
  // marked `built: false`. Linking must never cause compilation, so this does
  // not rebuild; it reports, and the build that asked for the link is the one
  // that recompiles the root. Raising here took down the link of every root
  // because one root's cache was gone.
  const onMiss = miss => log(`[link] ${miss.root}: ${describeArtifactMiss(miss)}; linking it as unbuilt`)
  const retained = items === null
    ? listArtifacts(project, branch, storeRoot, { onMiss })
    : items.map(({ project: itemProject, root, branch: itemBranch, buildId = null, deliveryOutput = null }) => {
      if (!itemProject || !root || !itemBranch) throw new Error('linkBook items require project, root and branch')
      // The item names the exact build its chooser resolved, and the linker
      // stays a read of that choice: substituting the newest retained build
      // here would serve bytes nobody selected. Bytes gone report their miss
      // and the root links as unbuilt; falling back belongs to whoever
      // chooses, as it does in preview's readIntegrationArtifact.
      const held = resolveArtifact(itemProject, root, itemBranch, { buildId, storeRoot })
      if (held?.miss) { onMiss(held); return null }
      // Classroom delivery supplies its already checked student editions in a
      // separate staging tree. The retained master and its provenance are immutable.
      return held && deliveryOutput ? { ...held, deliveryOutput } : held
    }).filter(Boolean)
  const bySlug = new Map(retained.map(entry => [entry.provenance.root, entry]))
  // This is the disposable assembly, seeded from the previous build's output.
  // Overlaying it retains every superseded _assets/<buildId> forever. Assemble
  // only the selected artifacts; their immutable stores remain untouched.
  rmSync(into, { recursive: true, force: true })
  mkdirSync(into, { recursive: true })

  // THE LINK PHASE USES THE APP'S OWN EXTRACTOR. `extractHtmlToc` is already in
  // the tree -- it survived the deletion -- and it reads `page-info.json`,
  // strips position prefixes, falls back to a document's own first heading,
  // numbers chapters inside parts, and pulls each page's real headings out of
  // the rendered HTML. My first version hand-built chapter and subsection rows
  // instead, which invented a shape next to the one every consumer already
  // reads. So this writes the input the extractor needs and lets it produce the
  // table of contents.
  // A declared PART keeps its classification. `extractHtmlToc` reads
  // `tocLevel === 'part'` to reset chapter numbering within the part, so losing
  // it renumbers every chapter in the book -- agent-icck's `305067f9c` requires
  // the declared part sources to stay Part rows in the served TOC and the page
  // manifest. Levels come from the revision's own config, matched on the exact
  // source path.
  const levelFor = new Map((declaredEntries || []).map(entry => [entry.path, entry.level]))
  const roleFor = new Map(Object.entries(sourceRoles || {}))
  const selectedBySource = new Map()
  if (outputs !== null) {
    if (!Array.isArray(outputs)) throw new Error('[link] outputs must be an array when supplied')
    for (const output of outputs) {
      if (!output || typeof output.source !== 'string' || typeof output.file !== 'string') {
        throw new Error('[link] selected outputs require source and file')
      }
      const file = cleanOutputPath(output.file)
      if (!selectedBySource.has(output.source)) selectedBySource.set(output.source, [])
      selectedBySource.get(output.source).push({ ...output, file })
    }
  }

  const pages = []
  const entries = []
  for (const root of declaredRoots) {
    const held = bySlug.get(root)
    if (!held) {
      entries.push({ root, built: false })
      continue
    }
    const selections = outputs === null ? null : selectedBySource.get(root)
    if (outputs !== null && (!selections || selections.length === 0)) {
      throw new Error(`[link] ${root}: no page output is selected for this declared root`)
    }
    const rootPages = selections
      ? (held.deliveryOutput
        ? [held.output, held.deliveryOutput].flatMap(directory => copySelectedOutputs(directory, into, root,
          selections.filter(selection => (existsSync(join(held.deliveryOutput, selection.file)) ? held.deliveryOutput : held.output) === directory)))
        : copySelectedOutputs(held.output, into, root, selections))
      : (() => {
        for (const file of readdirSync(held.output)) {
          cpSync(join(held.output, file), join(into, file), { recursive: true })
        }
        return authoringPages(findHtmlPages(held.output), root)
          .map(file => ({ file, variant: inferVariant(file, root) }))
      })()
    if (rootPages.length === 0) {
      throw new Error(`[link] ${root}: retained artifact ${held.buildId} contains no HTML page`)
    }
    // NO TITLE. The extractor's order is
    // `stripPositionPrefix(entry.title) || firstHeadingText(html) || entry.title`,
    // so ANY title here wins over the document's own first heading -- measured:
    // passing the root's stem made every chapter's TOC row read "a" instead of
    // "Chapter A". The linker has no business naming a page the page names
    // itself, and the extractor's own comment says so: *"the app cannot invent
    // a name beyond that"*. An empty title lets the heading through.
    // `width`/`height` are the app's existing convention for an HTML page --
    // `format-builders.mjs` writes `1041 x 1000` for every html page -- and
    // the document manifest REFUSES a page without positive dimensions, so
    // omitting them failed the build after a good render. Not invented here;
    // taken from the path that already serves HTML.
    const sourceRole = roleFor.get(root) || held.provenance.tldaRole
    for (const rootPage of rootPages) pages.push({
      file: rootPage.file, title: '', width: HTML_PAGE_WIDTH, height: HTML_PAGE_HEIGHT,
      ...(rootPage.variant ? { variant: rootPage.variant } : {}),
      // `source` is the declared root this page came from, which is what the
      // course-surface consumer matches on, and `tocLevel` carries a declared
      // part through to the TOC and the manifest.
      // AN OBJECT, NOT A STRING, and the two files differ on purpose:
      // `page-info.json` pages carry `source: { file }` -- `course-app-build.mjs`
      // selects on `page.source.file`, and `projects.mjs` builds the same shape
      // when it turns a toc row into a page row -- while `toc.json` rows carry
      // `source` as a bare path string, which is what `projects.mjs:1481`
      // filters on. I wrote a string into both, so the publication's page
      // selection read `undefined` for every page.
      source: {
        file: root,
        ...(sourceRole ? { role: sourceRole } : {}),
      },
      ...(sourceRole ? { tldaRole: sourceRole } : {}),
      ...(levelFor.get(root) ? { tocLevel: levelFor.get(root) } : {}),
      // WHICH BUILD PRODUCED THIS PAGE, published where a reader of
      // `page-info.json` can reach it. The model records this in the artifact's
      // provenance and the TOC row already carries it, but the page list did
      // not -- so the version stamp had no per-page answer and computed one from
      // the Yjs sentinel instead, which tracks the last SHADOW COMMIT rather
      // than the render. A failed build still advances that sentinel, so a
      // served page was labelled `rendered 4665d52` when `4665d52` produced
      // nothing and the bytes came from `c8f805b`.
      //
      // Publishing it does not fix the stamp; it gives the stamp something true
      // to read. Skip's invariant is that the displayed artifact's source must
      // be identifiable, and a book's pages genuinely differ -- one document
      // cannot have one rendered revision when its chapters came from different
      // builds.
      build: {
        buildId: held.buildId,
        project: held.provenance.project,
        branch: held.heldOn,
        sourceRevision: held.provenance.sourceRevision,
        retainedAt: held.provenance.retainedAt,
        ...(held.provenance.referencedSources?.length ? { referencedSources: held.provenance.referencedSources } : {}),
      },
    })
    entries.push({
      root,
      built: true,
      page: rootPages[0].file,
      pages: rootPages.map(page => page.file),
      // The provenance travels with the page, because Skip's authoring
      // invariant asks for it: *"It should be possible to identify which
      // source/build produced the artifact currently being displayed."*
      buildId: held.buildId,
      sourceRevision: held.provenance.sourceRevision,
      libraryRevision: held.provenance.libraryRevision ?? null,
      retainedAt: held.provenance.retainedAt,
      ...(held.provenance.referencedSources?.length ? { referencedSources: held.provenance.referencedSources } : {}),
    })
  }

  // `page-info.json` is the build's own pairing statement and the client reads
  // it directly, so the linker writes it for the assembled set rather than
  // leaving a stale one from whichever build ran last.
  // WRITTEN TWICE, ON PURPOSE, and the order is the point.
  //
  // First with empty titles, because the extractor's order is
  // `stripPositionPrefix(entry.title) || firstHeadingText(html) || entry.title`
  // -- any title supplied here beats the document's own heading, and a title
  // the linker invented is not the page's name. So the extractor derives the
  // real one from the rendered HTML.
  //
  // Then again with those derived titles filled in, because `page-info.json` is
  // read by consumers that need a page's name -- the canvas heading bridge among
  // them, which book-build-advocate-jr found reading empty strings. Leaving them
  // empty made every page nameless on the canvas while the TOC looked right.
  writeFileSync(join(into, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  let toc = pages.length > 0 ? extractHtmlToc(into) : []
  if (pages.length > 0) {
    // A page's name is its `chapter` row, which the extractor emits first for
    // that page number. Pages are 1-indexed there.
    // A page's name is its first structural row for that page number. PART rows
    // count: a part's page would otherwise keep an empty title, since its row is
    // `level: 'part'` rather than `chapter` -- the recovered-title pass has to
    // include them or every part page on the canvas is nameless.
    const titleForPage = new Map()
    for (const row of toc) {
      const structural = row.level === 'chapter' || row.level === 'part'
      if (structural && !titleForPage.has(row.page)) titleForPage.set(row.page, row.title)
    }
    pages.forEach((page, index) => {
      const derived = titleForPage.get(index + 1)
      // Falls back to the page's own file stem rather than staying empty: a
      // nameless page is the defect, and a page whose HTML carries no heading at
      // all still needs something a consumer can show.
      page.title = derived || page.file.split('/').pop().replace(/\.html?$/i, '')
    })
    writeFileSync(join(into, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
  }

  // Declared roots with nothing retained, appended in the shape the two
  // existing consumers apply: `server/routes/projects.mjs:1481` keeps them with
  // `.filter(row => row?.unbuilt && row.source)`, and
  // `src/panels/TocTab.tsx:799` draws `toc-item-unbuilt` from `unbuilt` while
  // `:809` makes the title unclickable. They are NOT in `page-info.json`,
  // because the extractor refuses a declared page that was not produced -- an
  // unbuilt root has no page by definition, and claiming one would turn a
  // frozen chapter into a failed build.
  for (const entry of entries.filter(row => !row.built)) {
    // An unbuilt PART stays a part row, so a frozen part does not silently
    // become a chapter in the contents.
    toc.push({
      title: entry.root, level: levelFor.get(entry.root) === 'part' ? 'part' : 'chapter',
      page: null, targetFile: entry.root, source: entry.root, unbuilt: true,
    })
  }

  const entryOrder = new Map(entries.map((entry, index) => [entry.root, index]))
  const rootByPage = new Map(pages.map((page, index) => [index + 1, page.source.file]))
  const orderedToc = toc
    .map((row, index) => {
      const root = row.unbuilt ? row.source : rootByPage.get(row.page)
      const order = entryOrder.get(root)
      if (order === undefined) {
        throw new Error(`[link] TOC row does not map to a declared root (page ${row.page ?? 'unbuilt'})`)
      }
      return { row, index, order }
    })
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map(({ row }) => row)
  toc = orderedToc

  // Roots that were retained but are not declared on this branch: reported
  // rather than dropped silently, since a retained artifact nothing links to is
  // either a stale declaration or a bug, and both are worth seeing.
  const undeclared = retained.map(entry => entry.provenance.root).filter(root => !declaredRoots.includes(root))
  const report = {
    project, branch,
    // The assembled page list, so the adapter can build its document manifest
    // from exactly what was linked rather than re-reading the file.
    pages,
    // Each root's artifact carries its own shared assets under its build id,
    // with the page's references rewritten to match, so the linker copies them
    // in with everything else and no book-wide bundle exists to go stale. The
    // constraint that killed the bundle -- a root keeps the assets it was built
    // WITH -- holds because two builds cannot share an asset path.
    sharedAssets: 'per-build',
    linkedAt: new Date().toISOString(),
    entries,
    ...(undeclared.length > 0 ? { undeclaredRetainedRoots: undeclared } : {}),
  }
  writeFileSync(join(into, 'toc.json'), `${JSON.stringify(toc, null, 2)}\n`)
  // The linker's own record, beside the reader-facing TOC: what it assembled,
  // from which builds, and what it could not.
  writeFileSync(join(into, 'link-report.json'), `${JSON.stringify(report, null, 2)}\n`)
  const builtCount = entries.filter(entry => entry.built).length
  log(`[link] ${project}@${branch}: ${builtCount} of ${entries.length} roots linked from retained artifacts`
    + `${undeclared.length > 0 ? `, ${undeclared.length} retained root(s) not declared here` : ''}`)
  return report
}

function cleanOutputPath(value) {
  const file = String(value).replace(/\\/g, '/')
  if (!file || file.startsWith('/') || file.split('/').some(part => part === '..' || part === '')) {
    throw new Error(`[link] selected output path is not relative to the artifact: ${value}`)
  }
  if (!/\.html?$/i.test(file)) throw new Error(`[link] selected output is not HTML: ${value}`)
  return file
}

function inferVariant(file, root) {
  if (file.endsWith('-solutions.html')) return 'solutions'
  if (root.startsWith('decks/')) return 'slides'
  return undefined
}

/**
 * The pages an author sees for one root. Older retained homework builds hold
 * two renders --
 * the handout (`<stem>.html`) and the whole assignment (`<stem>-solutions.html`)
 * -- and the author writes one document, so the authoring book shows it once,
 * as the whole assignment. Skip, chat#10483029: "Why can't I just see what's in
 * the homework? In a way where I can see the exercises and the template and the
 * solution". Both files stay on disk for links into either; only the page list
 * shrinks. A publication selects its outputs and never reaches this.
 */
function authoringPages(files, root) {
  if (!/^homework\/[^/]+\.qmd$/i.test(root) || /\.(?:handout|solutions)\.qmd$/i.test(root)) return files
  const stem = root.replace(/\.qmd$/i, '')
  const handout = `${stem}.html`
  const master = `${stem}-solutions.html`
  return files.includes(handout) && files.includes(master) ? files.filter(file => file !== handout) : files
}

/** The linker's ordinary pages, excluding unreleased solution outputs. */
export function retainedLessonOutputs(directory, root) {
  return findHtmlPages(directory)
    .filter(file => inferVariant(file, root) !== 'solutions')
    .map(file => ({ file, source: root, ...(inferVariant(file, root) ? { variant: inferVariant(file, root) } : {}) }))
}

function findHtmlPages(directory, prefix = '') {
  const pages = []
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const file = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (entry.name === '_assets' || entry.name.endsWith('_files')) continue
      pages.push(...findHtmlPages(directory, file))
    } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      pages.push(file)
    }
  }
  return pages.sort((a, b) => {
    const aSolutions = a.endsWith('-solutions.html')
    const bSolutions = b.endsWith('-solutions.html')
    if (aSolutions !== bSolutions) return aSolutions ? 1 : -1
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function copySelectedOutputs(sourceDir, into, root, selections) {
  const pages = []
  let copiedSharedAssets = false
  for (const selection of selections) {
    const file = selection.file
    const source = resolve(sourceDir, file)
    const rel = relative(resolve(sourceDir), source)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || !existsSync(source) || !statSync(source).isFile()) {
      throw new Error(`[link] ${root}: selected page ${file} is absent from retained artifact ${sourceDir}`)
    }
    const destination = join(into, file)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(source, destination)
    const support = file.replace(/\.html?$/i, '_files')
    const supportSource = join(sourceDir, support)
    if (existsSync(supportSource)) cpSync(supportSource, join(into, support), { recursive: true })
    // A generated handout may retain its original figure directory after the
    // page is renamed. Follow the existing render-dependency closure, not
    // navigation links to other pages or authored source.
    const dependencies = collectHtmlArtifactPaths(sourceDir, { mainFiles: [file], renderDependenciesOnly: true })
    for (const dependency of dependencies.paths) {
      if (dependency === file) continue
      const dependencySource = resolveContainedPath(sourceDir, dependency)
      const target = resolveContainedPath(into, dependency)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(dependencySource, target)
    }
    const variant = selection.variant || inferVariant(file, root)
    // A student page's own downloads (the homework handout archive) are links,
    // not render dependencies; a publication posts them, so the linked copy
    // carries them too. A solutions page's links are never carried.
    if (variant !== 'solutions' && !/(?:-|\.)solutions\.html?$/i.test(file)) {
      const downloads = collectHtmlArtifactPaths(sourceDir, { mainFiles: [file], followHtmlLinks: false })
      for (const download of downloads.paths) {
        if (!/\.(?:pdf|zip)$/i.test(download) || /solution/i.test(download)) continue
        const target = resolveContainedPath(into, download)
        mkdirSync(dirname(target), { recursive: true })
        cpSync(resolveContainedPath(sourceDir, download), target)
      }
    }
    const shared = join(sourceDir, '_assets')
    if (!copiedSharedAssets && existsSync(shared)) {
      cpSync(shared, join(into, '_assets'), { recursive: true })
      copiedSharedAssets = true
    }
    pages.push({ file, variant })
  }
  return pages
}

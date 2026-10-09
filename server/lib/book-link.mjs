import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listArtifacts, readArtifact } from './build-artifacts.mjs'
import { extractHtmlToc } from './html-toc-extractor.mjs'

// The app's page size for rendered HTML, matching `format-builders.mjs`'s html
// path. A book's pages are HTML pages and are measured the same way.
// Narrowest page whose gutter schedule yields the 799px published article:
// 799 + 2x121 floor. Measured, not chosen: the embed showed 698 at 800 wide.
const HTML_PAGE_WIDTH = 1041
const HTML_PAGE_HEIGHT = 1000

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
export function linkBook({ project, branch = 'main', declaredRoots = [], declaredEntries = null, pageNames = null, into, storeRoot = null, items = null, log = console.log }) {
  if (!project || !into) throw new Error('linkBook requires project and into')
  const retained = items === null
    ? listArtifacts(project, branch, storeRoot)
    : items.map(({ project: itemProject, root, branch: itemBranch }) => {
      if (!itemProject || !root || !itemBranch) throw new Error('linkBook items require project, root and branch')
      return readArtifact(itemProject, root, itemBranch, { storeRoot })
    }).filter(Boolean)
  const bySlug = new Map(retained.map(entry => [entry.provenance.root, entry]))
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
  // it renumbers every chapter in the book -- agent-icck's `45bfcad9d` requires
  // the declared part sources to stay Part rows in the served TOC and the page
  // manifest. Levels come from the revision's own config, matched on the exact
  // source path.
  const levelFor = new Map((declaredEntries || []).map(entry => [entry.path, entry.level]))
  // The served page name per root, when its declaration overrides the stem
  // (the course's solutions documents declare a `-solutions.html`
  // `output-file`, and the render's own cross-document links use that name —
  // see `declaredPageNameFor` in build-quarto-project.mjs). Absent an override
  // the page is the stem, exactly as before. A path-shaped or malformed entry
  // is ignored rather than trusted.
  const pageNameFor = new Map((pageNames || [])
    .filter(entry => typeof entry?.path === 'string' && typeof entry?.page === 'string'
      && entry.page.trim() && !entry.page.includes('/') && !entry.page.includes('\\'))
    .map(entry => [entry.path, entry.page.trim()]))

  const pages = []
  const entries = []
  for (const root of declaredRoots) {
    const held = bySlug.get(root)
    if (!held) {
      entries.push({ root, built: false })
      continue
    }
    for (const file of readdirSync(held.output)) {
      cpSync(join(held.output, file), join(into, file), { recursive: true })
    }
    // The page this root produced, named as the extractor expects: a path
    // relative to the output directory. It must exist there by now, since the
    // artifact's bytes were just copied in -- and `extractHtmlToc` refuses a
    // declared page whose HTML is absent, which is the check that catches a
    // retained artifact missing its page.
    const page = pageNameFor.get(root) || pageFileFor(root)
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
    pages.push({
      file: page, title: '', width: HTML_PAGE_WIDTH, height: HTML_PAGE_HEIGHT,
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
      source: { file: root },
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
        sourceRevision: held.provenance.sourceRevision,
        retainedAt: held.provenance.retainedAt,
      },
    })
    entries.push({
      root,
      built: true,
      page,
      // The provenance travels with the page, because Skip's authoring
      // invariant asks for it: *"It should be possible to identify which
      // source/build produced the artifact currently being displayed."*
      buildId: held.buildId,
      sourceRevision: held.provenance.sourceRevision,
      libraryRevision: held.provenance.libraryRevision ?? null,
      retainedAt: held.provenance.retainedAt,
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

/** The page a root renders to, relative to the output directory. */
function pageFileFor(root) {
  const clean = String(root).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  return clean.replace(/\.qmd$/i, '.html')
}

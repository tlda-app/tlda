/**
 * An old version of a document, rendered by the renderer that renders its
 * live page.
 *
 * ONE RULE, STATED ONCE: history renders a page the way the live route
 * renders it, so the two columns of a comparison are always one renderer's
 * output and a difference between them is a difference in the document.
 *
 * Before this existed, every historical page went to Quarto -- including a
 * Markdown project's, whose live page is MarkdownIt -- and the comparison
 * reported the renderers' disagreement as the document's changes.
 *
 * ONE RESOLUTION DECIDES ALL THREE THINGS: which document the requested page
 * alias names, which file that is in the asked-for revision, and which
 * renderer draws it. They are answered together by
 * `historicalDocumentForPage` and must never be answered separately, because
 * a page alias and a file stem are not the same question.
 *
 * That is not hypothetical. `scratch-tuesday-deck-storyboard` serves
 * `tuesday-deck-storyboard.md` at the alias `index.html`, because a Markdown
 * project's main document is its default column. The source tree also
 * contains an unrelated `index.qmd`. Resolving the alias by probing its stem
 * for source extensions answered `index.qmd` -- a different document -- while
 * the renderer was chosen from the column that owns the alias. The result
 * was the course index page rendered through MarkdownIt and served as the
 * storyboard's history: wrong document and wrong renderer at once, and a
 * same-version comparison that reported 4,056 deletions on a document nobody
 * had edited. Measured 2026-10-17.
 *
 * THE LIVE ROUTE OWNS THE ALIAS. When a lazy Markdown column claims the
 * requested page, that column's `sourceFile` IS the document and its `file`
 * IS the output name -- the same answer the live `.html` route gives. Only
 * when no column claims the alias does the stem probe decide, which is what
 * keeps Quarto's pages, and a `.md` merely included in a Quarto build,
 * exactly as they were.
 *
 * BYTES COME FROM THE SELECTED REVISION. A document the current tree names
 * but the asked-for version does not contain is reported as absent from that
 * version. It is never silently replaced by whatever file the stem probe can
 * find, which is the substitution that produced the failure above.
 *
 * A renderer with no historical implementation FAILS SAYING SO. Falling back
 * to Quarto is what produced the original defect, and a fallback that
 * silently renders the wrong thing is worse than a version that reports it
 * cannot be shown -- the compare column has somewhere to put a failure and
 * nowhere to put a lie.
 */
// @ts-ignore -- vanilla JS module
import { documentAxes } from '../../shared/document-formats.mjs'
import { ensureHistoricalMarkdownPage, liveMarkdownColumnForPage, liveMarkdownColumnForRoot } from './historical-markdown.mjs'
import { ensureHistoricalQuartoPage, historicalQuartoPagePath, historicalQuartoRootForPage, rootInVersion } from './historical-quarto.mjs'
import { readProject } from './project-store.mjs'

export { historicalQuartoRootForPage as historicalPageRootFor } from './historical-quarto.mjs'

/**
 * Which document a historical page alias names, in one answer.
 *
 * Returns `{ root, page, renderer, column }`, or null when the project is
 * unknown or the alias names nothing in that version. `page` is the output
 * alias the render must be cached under, so the cache, the root and the
 * served name stay in correspondence.
 */
export async function historicalDocumentForPage(name, hash7, page, project = null) {
  const record = project || await readProject(name)
  if (!record) return null
  const column = await liveMarkdownColumnForPage(name, record, page)
  // A filed Lean document has no historical renderer yet; it is not Markdown.
  if (column?.format === 'lean' || column?.storage) return null
  if (column) {
    // The live route serves this alias from this source file, so history must
    // too. Absent from the version means absent, not "find something close".
    if (!await rootInVersion(name, hash7, column.sourceFile)) return null
    return { root: column.sourceFile, page: column.file || page, renderer: 'markdown', column }
  }
  const probed = await historicalQuartoRootForPage(name, hash7, page)
  if (!probed) return null
  return { root: probed, page: historicalQuartoPagePath(probed), renderer: documentAxes(record).renderer, column: null }
}

/**
 * The same resolution keyed on the root, for the API route, which names a
 * source file rather than a page alias. The alias still comes from the live
 * column when one owns this root, so the render is cached under the name the
 * serve path will later ask for.
 */
export async function historicalDocumentForRoot(name, hash7, root, project = null) {
  const record = project || await readProject(name)
  if (!record) throw new Error(`${name} is not a project, so version ${hash7} of ${root} cannot be rendered`)
  const column = await liveMarkdownColumnForRoot(name, record, root)
  if (column?.format === 'lean') throw new Error(`${root} is a Lean document; version ${hash7} has no historical page renderer`)
  if (column?.storage) throw new Error(`${root} is a window onto ${column.storage.project}; its history is that project's`)
  if (column) return { root, page: column.file || historicalQuartoPagePath(root), renderer: 'markdown', column }

  // ONE OUTPUT NAME, ONE DOCUMENT. Marking a cache entry with its root stops
  // one root's marker answering for another, but nothing stopped two roots
  // writing the SAME page: `index.qmd` and a default column's
  // `tuesday-deck-storyboard.md` both land on `index.html`, so whichever
  // rendered last owned the bytes and the other's request was answered with
  // them. Refused here, before any marker is read or written, so neither the
  // stale read nor the overwrite can happen.
  //
  // THE TRADE-OFF, named rather than buried: an output name a current column
  // owns refuses a REMOVED historical root that once produced it -- an old
  // `index.md` that was the document before the default column was renamed
  // now reports that it has no page of its own, instead of being served. The
  // alternative is keying the cache by page as well as root, which changes
  // the cache key for every renderer. Refusing is the smaller change and it
  // fails loudly; the alternative is available if that history is wanted.
  const page = historicalQuartoPagePath(root)
  const owner = await liveMarkdownColumnForPage(name, record, page)
  if (owner && owner.sourceFile !== root) {
    throw new Error(
      `${page} is served from ${owner.sourceFile}, so version ${hash7} of ${root} has no page of its own.`
      + ` Rendering it would overwrite ${owner.sourceFile}'s history at the same name.`,
    )
  }
  return { root, page, renderer: documentAxes(record).renderer, column: null }
}

/**
 * Which renderer owns a historical page, for the serve path's decision about
 * whether a cached file may be sent straight from disk.
 */
export async function historicalRendererForPage(name, hash7, page, project = null) {
  const resolved = await historicalDocumentForPage(name, hash7, page, project)
  return resolved?.renderer ?? null
}

/**
 * Render `root` as it was at shadow version `hash7`, once, with whichever
 * renderer owns it. Returns `{ dir, page }`: the cache directory and the page
 * path inside it.
 *
 * Callers that already resolved the alias pass `resolved` so the answer is
 * not recomputed and cannot differ between the two calls.
 */
export async function ensureHistoricalPage(name, hash7, root, log = console.log, { resolveAgentNames = null, resolved = null } = {}) {
  const project = await readProject(name)
  if (!project) throw new Error(`${name} is not a project, so version ${hash7} of ${root} cannot be rendered`)
  const document = resolved || await historicalDocumentForRoot(name, hash7, root, project)
  if (document.renderer === 'markdown') {
    return ensureHistoricalMarkdownPage(name, hash7, document.root, log, {
      resolveAgentNames, column: document.column, page: document.page,
    })
  }
  if (document.renderer === 'quarto') return ensureHistoricalQuartoPage(name, hash7, document.root, log)
  throw new Error(
    `${name} renders with ${document.renderer}, and history has no ${document.renderer} renderer.`
    + ` Rendering ${document.root} at ${hash7} with Quarto instead would compare two different renderers' output,`
    + ` which reads as changes nobody made.`,
  )
}

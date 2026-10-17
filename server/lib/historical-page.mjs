/**
 * An old version of a document, rendered by the renderer that renders its
 * live page.
 *
 * ONE RULE, STATED ONCE: history renders a page the way live renders it, so
 * the two columns of a comparison are always one renderer's output and a
 * difference between them is a difference in the document.
 *
 * Before this existed, every historical page went to Quarto -- including a
 * Markdown project's, whose live page is MarkdownIt. The comparison then
 * reported the renderers' disagreement as the document's changes.
 *
 * THE RULE IS NOT "THE PROJECT'S RENDERER", because that is not what live
 * does either. Live asks first whether the page is a lazy Markdown column;
 * a LaTeX or identity project's Markdown PARTS render through MarkdownIt
 * there, and keying on the project's renderer alone would send their history
 * to Quarto, or to an error for a renderer history has no implementation of.
 * Only when there is no such column does the project's own renderer decide --
 * which is also what answers for a root that existed in an older version and
 * is gone from the current tree, since it has no live column to find.
 *
 * A `.md` merely INCLUDED in a Quarto build is not a column, so it stays with
 * Quarto. That was the case worth not breaking, and asking the live question
 * is what keeps it right rather than a rule about file extensions.
 *
 * A renderer with no historical implementation FAILS SAYING SO. Falling back
 * to Quarto is what produced the defect, and a fallback that silently renders
 * the wrong thing is worse than a version that reports it cannot be shown --
 * the compare column has somewhere to put a failure and nowhere to put a lie.
 */
// @ts-ignore -- vanilla JS module
import { documentAxes } from '../../shared/document-formats.mjs'
import { ensureHistoricalMarkdownPage, liveMarkdownColumnForPage } from './historical-markdown.mjs'
import { ensureHistoricalQuartoPage, historicalQuartoPagePath } from './historical-quarto.mjs'
import { readProject } from './project-store.mjs'

export { historicalQuartoRootForPage as historicalPageRootFor } from './historical-quarto.mjs'

async function requireProject(name, hash7, root) {
  const project = await readProject(name)
  if (!project) throw new Error(`${name} is not a project, so version ${hash7} of ${root} cannot be rendered`)
  return project
}

/**
 * Which renderer owns a historical page, keyed on the PAGE so the serve path
 * can ask without resolving its root through git.
 *
 * Returns `'markdown'`, `'quarto'`, or the project's renderer name when
 * history has no implementation for it. An unknown project answers `null`.
 */
export async function historicalRendererForPage(name, page, project = null) {
  const record = project || await readProject(name)
  if (!record) return null
  if (await liveMarkdownColumnForPage(name, record, page)) return 'markdown'
  return documentAxes(record).renderer
}

/**
 * Render `root` as it was at shadow version `hash7`, once, with whichever
 * renderer owns it. Returns `{ dir, page }`: the cache directory and the page
 * path inside it.
 *
 * `resolveAgentNames` reaches the Markdown renderer, which resolves a task
 * document's mentions with the fleet's display names; the Quarto renderer has
 * no use for them and never calls it.
 */
export async function ensureHistoricalPage(name, hash7, root, log = console.log, { resolveAgentNames = null } = {}) {
  const project = await requireProject(name, hash7, root)
  const page = historicalQuartoPagePath(root)
  const column = await liveMarkdownColumnForPage(name, project, page)
  if (column) return ensureHistoricalMarkdownPage(name, hash7, root, log, { resolveAgentNames, column })
  const { renderer } = documentAxes(project)
  if (renderer === 'markdown') return ensureHistoricalMarkdownPage(name, hash7, root, log, { resolveAgentNames })
  if (renderer === 'quarto') return ensureHistoricalQuartoPage(name, hash7, root, log)
  throw new Error(
    `${name} renders with ${renderer}, and history has no ${renderer} renderer.`
    + ` Rendering ${root} at ${hash7} with Quarto instead would compare two different renderers' output,`
    + ` which reads as changes nobody made.`,
  )
}

// Line- and text-anchored marks are placed through the source lookup that a
// LaTeX build writes (lookup.json, from synctex). A document rendered any other
// way, such as a Quarto HTML deck or chapter, has none: its lookup.json is empty.
export const NO_SOURCE_LOOKUP_MESSAGE =
  "this document has no source lookup (it is not LaTeX-rendered, e.g. a Quarto HTML deck or chapter), " +
  "so line- and text-anchored highlights and arrows aren't available; use a card or a page-anchored mark"

/** Whether a project's build writes a source lookup. A project with no recorded renderer predates the field and is LaTeX. */
export function projectHasSourceLookup(project) {
  return !project?.renderer || project.renderer === 'latex'
}

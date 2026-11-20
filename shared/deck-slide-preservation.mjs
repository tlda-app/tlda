import { parseDeckOutline } from './deck-outline.mjs'

export const SLIDE_CUT_ROUTE = 'For a cut or move out of the presented deck explicitly ordered by Skip, use tlda deck-outline apply <outline-file> --approval-id <Skip-message-id> (add --delete-removed to delete rather than unplace). The server verifies that message; do not bypass this refusal with a shell write.'

export function isQmdDeck(source, file = '') {
  if (!/\.qmd$/i.test(file)) return false
  const frontmatter = String(source).match(/^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || ''
  return /\b(?:revealjs|beamer|pptx)\b/.test(frontmatter) || /(?:^|[/\\])decks[/\\]/.test(file)
}

function slides(source) {
  const deck = parseDeckOutline(source)
  return [...deck.orphanSlides, ...deck.sections.flatMap(section => section.slides), ...deck.librarySlides]
}

/** Compare the presented slide identities, including inherited library status.
 * The same parser that materializes an outline owns headings, fences and IDs.
 * Approval permits an intentional cut, but never leaves a dangling library link.
 */
export function checkDeckSlidePreservation(before, after, { approved = false } = {}) {
  const oldSlides = slides(before)
  const nextSlides = slides(after)
  const nextPresented = new Set(nextSlides.filter(slide => !slide.library && !slide.unplaced).map(slide => slide.id))
  const nextIds = new Set(nextSlides.map(slide => slide.id))
  const missing = oldSlides.filter(slide => !slide.library && !slide.unplaced && !nextPresented.has(slide.id))
  const removedLibrary = oldSlides.filter(slide => slide.library && !nextIds.has(slide.id))
  const links = []
  for (const slide of nextSlides.filter(slide => !slide.library && !slide.unplaced)) {
    // Matches Markdown links, HTML hrefs, and Quarto cross-references. A word
    // boundary alone would confuse #foo and #foo-bar, so compare full IDs.
    const refs = new Set([...slide.rawSource.matchAll(/(?:#|@)([\w][\w:.-]*)/g)].map(match => match[1]))
    for (const target of removedLibrary) if (refs.has(target.id)) links.push({ slide, target })
  }
  const problems = [
    ...(!approved ? missing.map(slide => `Presented slide removed or hidden: #${slide.id} — ${slide.title}.`) : []),
    ...links.map(({ slide, target }) => `Presented slide #${slide.id} — ${slide.title} still links to removed library slide #${target.id} — ${target.title}. Keep that library slide.`),
  ]
  return { allow: problems.length === 0, missing, links, reason: problems.length ? `${problems.join('\n')}\n${SLIDE_CUT_ROUTE}` : null }
}

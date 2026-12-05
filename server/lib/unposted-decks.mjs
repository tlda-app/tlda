/**
 * The course index as the app serves it lists the course's decks that no
 * schedule row links yet, each opening its own project here. The schedule
 * links a deck only once it is posted, so without this a deck being written
 * has no way in from the index. Serve-time only: the published site renders
 * the index through the publisher and never passes through here.
 */

const escape = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

// A course deck project declares a root `decks/<name>.qmd`.
const deckRoot = project => (Array.isArray(project?.documentRoots) ? project.documentRoots : [])
  .map(root => typeof root === 'string' ? root : root?.path)
  .find(path => typeof path === 'string' && /^decks\/[^/]+\.qmd$/.test(path)) || null

/** Deck projects in the bound `course` checkout whose page the index html does not link. */
export function unpostedDecks(html, projects, course) {
  const linked = new Set([...String(html).matchAll(/decks\/([A-Za-z0-9._-]+)\.html/g)].map(match => match[1]))
  return projects
    .map(project => ({ project, deck: deckRoot(project) }))
    .filter(({ project, deck }) => !project.archived && project.pickerParent === course
      && deck && !linked.has(deck.slice('decks/'.length, -'.qmd'.length)))
    .map(({ project }) => project)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The index html with a section listing `decks`, before its main content ends. */
export function withUnpostedDecks(html, decks, titleOf) {
  if (!decks.length) return html
  const items = decks.map(deck =>
    `<li><a href="/?project=${encodeURIComponent(deck.name)}">${escape(titleOf(deck))}</a> (${escape(deck.name)}), not yet posted</li>`)
  const section = `<section id="tlda-unposted-decks"><h2>Decks not yet posted</h2><ul>${items.join('')}</ul></section>`
  const at = html.lastIndexOf('</main>')
  const end = at >= 0 ? at : html.toLowerCase().lastIndexOf('</body>')
  return end < 0 ? html + section : html.slice(0, end) + section + html.slice(end)
}

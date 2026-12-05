import type { HtmlTocEntry, PageInfoEntry } from '../synctexLookup'

export interface PublishedBookMember { file: string; title?: string }

/** TOC page numbers address the site's complete page list, including old direct links. */
export function orderedBookOutline(rows: HtmlTocEntry[], sitePages: PageInfoEntry[], members: readonly string[]) {
  const byFile = new Map<string, HtmlTocEntry[]>()
  for (const row of rows) {
    const file = sitePages[row.page - 1]?.file
    if (!file || (row.anchor === 'toc-title' && row.title === 'Table of contents')) continue
    const group = byFile.get(file)
    if (group) group.push(row)
    else byFile.set(file, [row])
  }
  return members.flatMap((file, index) =>
    (byFile.get(file) ?? []).map(row => ({ ...row, page: index + 1 })))
}

/** Quarto's rendered footer can name neighbors from an older edition. */
export function updateBookFooter(doc: Document, current: string, book: readonly PublishedBookMember[], base: URL) {
  const footer = doc.querySelector<HTMLElement>('nav.page-navigation')
  if (!footer) return
  const index = book.findIndex(page => page.file === current)
  for (const [direction, offset] of [['previous', -1], ['next', 1]] as const) {
    const slot = footer.querySelector(`.nav-page-${direction}`)
    if (!slot) continue
    slot.replaceChildren()
    const member = index >= 0 && book[index + offset]
    if (!member) continue
    const link = doc.createElement('a')
    link.className = 'pagination-link'
    link.href = new URL(member.file, base).href
    const label = doc.createElement('span')
    label.className = 'nav-page-text'
    label.textContent = member.title || member.file
    const arrow = doc.createElement('i')
    arrow.className = `bi bi-arrow-${offset < 0 ? 'left' : 'right'}-short`
    arrow.setAttribute('aria-hidden', 'true')
    if (offset < 0) link.append(arrow, ' ', label)
    else link.append(label, ' ', arrow)
    slot.append(link)
  }
  footer.style.display = index >= 0 && book.length > 1 ? '' : 'none'
}

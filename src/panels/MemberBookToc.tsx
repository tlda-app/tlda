import { useContext } from 'react'
import { BookContext } from '../BookContext'
import { useMemberBook } from '../bookCollection'
import { ProjectContext } from '../PanelContext'
import { TocTab } from './TocTab'

/**
 * The document tab's TOC with its book when it has one.
 *
 * A project that is a linked member of a served collection shows the book's
 * table of contents, so the reader sees and reaches the whole book from
 * inside any chapter. The context is scoped to this tab alone: notes,
 * doc-views and the canvas never see it, and a project that is no member
 * renders the standalone TOC exactly as before.
 */
export function MemberBookToc({ query }: { query: string }) {
  const doc = useContext(ProjectContext)
  // Already inside the viewer: its context stands, no member context over it
  // and no fetch to resolve one.
  const inViewer = useContext(BookContext)
  const memberBook = useMemberBook(inViewer ? undefined : doc?.projectName)
  if (inViewer || !memberBook) return <TocTab query={query} />
  return (
    <BookContext.Provider value={memberBook}>
      <TocTab query={query} />
    </BookContext.Provider>
  )
}

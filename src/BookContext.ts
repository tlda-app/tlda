import { createContext, useContext } from 'react'
import type { OfflineProgress } from './airplaneMode'

export type AirplaneState = 'off' | 'loading' | 'ready' | 'error'

export interface BookMember {
  key: string       // project name (manifest key)
  name: string      // display name (from manifest)
  format?: string
  // Set by the qmd builder only. A member is viewed by viewFormat(member), the
  // same question App.tsx asks of a standalone document — a deck reaches the
  // book either as format 'slides' or as a qmd that rendered to one, and
  // `format` alone cannot tell those apart from an ordinary qmd chapter.
  renderedFormat?: 'html' | 'slides'
  pages: number
  basePath: string
  sessionAt?: number  // timestamp of last push with session tag (for hot session)
}

export interface DerivedCollectionMember {
  name: string
  title: string
  item: string
  level: 'part' | 'chapter'
  linked: boolean
  // Mirrors the served member flag; absent reads as released.
  released?: boolean
}

export interface BookContextValue {
  bookName: string
  members: BookMember[]
  activeIndex: number
  switchTo: (index: number, variant?: 'slides') => void
  airplaneState: AirplaneState
  airplaneProgress: OfflineProgress
  airplaneError: string
  toggleAirplaneMode: () => void
  // Manifest-derived books only. Absent means the legacy book project: members
  // from stored config, TOC from the book's own output, membership mutable
  // through the members endpoint. Derived books resolve members from the
  // served collection, assemble the TOC from member outputs, and never write
  // membership — every derived-only branch keys on this flag, and the legacy
  // path behaves exactly as before.
  derived?: boolean
  // The full ordered collection for a derived book, including unlinked members
  // the viewer cannot load but the TOC still lists. Legacy books leave this
  // absent and TocTab reads the book output as before.
  collection?: DerivedCollectionMember[]
  // The accepted manifest revision the derived collection was read from.
  // Surfaced in failures so a stale or broken read names its revision.
  manifestRev?: string
  // Member pages only, set by useMemberBook. A member page is one document,
  // not the tabbed viewer, so a cross-member TOC row navigates to that
  // project instead of posting tlda-navigate for a viewer that is not there.
  // Absent in the viewer, where the postMessage path runs exactly as before.
  navigateCrossMember?: (targetFile: string, anchor: string | null, variant?: 'slides') => void
}

export const BookContext = createContext<BookContextValue | null>(null)

export function useBook() {
  return useContext(BookContext)
}

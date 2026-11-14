export interface DeckOutlineSlideMeta {
  index: number
  indexh?: number
  indexv?: number
  title?: string
  id?: string
  frames?: number
  fragmentSteps?: number
  sourceLine?: number | null
  sourceLineIsHeading?: boolean
  sourceKind?: string
  locked?: boolean
}

export type OutlineItemKind =
  | 'bullet'
  | 'r-stack-frame'
  | 'centered'
  | 'figure'
  | 'display'
  | 'table'
  | 'paragraph'

export interface DeckOutlineItem {
  kind: OutlineItemKind
  tag: string | null
  text: string
  id: string | null
  level?: number
  frameNumber?: number
  fragmentStep?: number
  rawTable?: string
  src?: string
  sourceLine: number
  endLine: number
  children: DeckOutlineItem[]
  frameItems?: DeckOutlineItem[]
}

export interface DeckOutlineNote {
  sourceLine: number
  endLine: number
  text: string
  raw: string
}

export interface DeckOutlineBackingEntry {
  id: string | null
  kind: string
  summary: string
  rawTable?: string
  sourceLine: number
  endLine: number
  fragmentStep?: number
}

export interface DeckOutlineBacking {
  subBulletCount: number
  deepBulletCount: number
  figureCount: number
  tableCount: number
  setupChunkCount: number
  hasNotes: boolean
  notePreview: string | null
  byId: Record<string, DeckOutlineBackingEntry>
  entries: DeckOutlineBackingEntry[]
}

export interface DeckOutlineSlideNode {
  kind: 'slide'
  id: string
  explicitId: string | null
  title: string
  rawTitle: string
  sectionTitle: string | null
  sectionId: string | null
  sourceLine: number
  endLine: number
  rawSource: string
  slideIndex: number | null
  slideNumber: number | null
  frames: number
  locked: boolean
  library: boolean
  unplaced: boolean
  empty: boolean
  items: DeckOutlineItem[]
  notes: DeckOutlineNote[]
  backing: DeckOutlineBacking
}

export interface DeckOutlineSectionNode {
  kind: 'section'
  id: string
  explicitId: string | null
  title: string
  rawTitle: string
  sourceLine: number
  endLine: number
  slideIndex: number | null
  slideNumber: number | null
  locked: boolean
  library: boolean
  unplaced: boolean
  epigraphItems: DeckOutlineItem[]
  notes: DeckOutlineNote[]
  slides: DeckOutlineSlideNode[]
}

export type DeckOutlineLibraryEntry = DeckOutlineSectionNode | DeckOutlineSlideNode

export interface ParsedDeckOutline {
  title: string | null
  subtitle: string | null
  sourceFile: string | null
  titleSlide: {
    id: string
    title: string
    slideIndex: number
    slideNumber: number
  } | null
  sections: DeckOutlineSectionNode[]
  orphanSlides: DeckOutlineSlideNode[]
  library: DeckOutlineLibraryEntry[]
  librarySlides: DeckOutlineSlideNode[]
  stats: {
    sectionCount: number
    slideCount: number
    librarySlideCount: number
    lockedSlideCount: number
    emptySlideCount: number
  }
}

export function parsePandocAttrs(attrInner: string): {
  id: string | null
  classes: Set<string>
  attrs: Record<string, string>
}

export function slugifyHeading(raw: string): string

export function cleanInlineMarkdown(
  raw: string,
  options?: { onSpanId?: (id: string, inner: string) => void }
): string

export function parseDeckOutline(
  input?:
    | string
    | {
        source?: string
        slides?: DeckOutlineSlideMeta[]
        sourceFile?: string | null
      },
  extraOpts?: {
    slides?: DeckOutlineSlideMeta[]
    sourceFile?: string | null
  },
): ParsedDeckOutline

export function formatDeckOutlineMarkdown(
  outline: ParsedDeckOutline,
  options?: { depth?: number; showIds?: boolean; showNotes?: boolean }
): string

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

export interface DeckOutlineNoteBlock {
  kind: 'discussion' | 'note'
  version: string | null
  source: string | null
  id: string | null
  text: string
  raw: string
  innerRaw: string
  sourceLine: number
  endLine: number
}

export interface DeckOutlineNote {
  sourceLine: number
  endLine: number
  text: string
  raw: string
  blocks?: DeckOutlineNoteBlock[]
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
  source: string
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
  options?: { depth?: number; showIds?: boolean; showNotes?: boolean; editable?: boolean }
): string

export function formatEditableDeckOutline(source: string, options?: { depth?: number }): string

export function formatEditableDeckOutlineEntry(
  source: string,
  id: string,
  options?: { depth?: number; from?: string | null; library?: boolean }
): string | null

export interface DeckOutlineExternalRef {
  key: string
  project: string | null
  revision: string | null
}

export function deckOutlineExternalRefs(editedOutlineMarkdown: string): DeckOutlineExternalRef[]

export interface DeckOutlineLockViolation {
  id: string
  title: string
  kind: 'section' | 'slide'
  reason: string
}

export interface DeckOutlineEditSummary {
  moved: Array<{ id: string; title: string; from: string; to: string }>
  reordered: Array<{ id: string | null; title: string }>
  renamed: Array<{ id: string; from: string; to: string }>
  textEdits: Array<{ id: string; from: string; to: string }>
  added: Array<{ kind: 'section' | 'slide' | 'item'; title: string; line: number }>
  imported: Array<{ id: string; newId: string; kind: string; title: string; from: string; renamedIds: Record<string, string> }>
  removed: Array<{ id: string; kind: string; title: string; keptInLibrary: boolean }>
  libraryChanged: Array<{ id: string; title: string; library: boolean }>
  lockChanged: Array<{ id: string; title: string; locked: boolean }>
  empty: Array<{ id: string; title: string; library: boolean }>
  unchanged: boolean
}

export interface DeckOutlineEditResult {
  ok: boolean
  nextSource: string | null
  depth?: number
  errors: string[]
  warnings: string[]
  lockViolations: DeckOutlineLockViolation[]
  lockOverridden?: boolean
  summary: DeckOutlineEditSummary | null
}

export interface DeckOutlineEditOptions {
  baseSource: string
  editedOutlineMarkdown: string
  depth?: number
  externalSources?: Record<string, string>
  allowLockedEdit?: boolean
  keepRemovedAsLibrary?: boolean
}

export function previewDeckOutlineEdits(options: DeckOutlineEditOptions): DeckOutlineEditResult
export function applyDeckOutlineEdits(options: DeckOutlineEditOptions): DeckOutlineEditResult

export function setDeckEntryLibrary(
  source: string,
  id: string,
  library: boolean,
  options?: { allowLockedEdit?: boolean }
): DeckOutlineEditResult

export interface DeckOutlineCommitResult {
  ok: boolean
  stale: boolean
  status?: string | number | null
  revision?: string | null
  expectedRevision?: string
  currentRevision?: string | null
  error?: string
}

export interface DeckEditIndexNode {
  kind: 'doc' | 'section' | 'slide' | 'item'
  id: string | null
  itemKind?: OutlineItemKind
  level?: number
  start: number
  end: number
  ownEnd?: number
  indent?: string
  display: string
  own?: {
    level: number
    title: string
    explicitId: string | null
    library: boolean
    locked: boolean
  } | null
  beatsFixed?: boolean
  inFixed?: boolean
  children: DeckEditIndexNode[]
  parent: DeckEditIndexNode | null
}

export interface DeckEditIndex {
  bom: string
  eol: string
  lines: string[]
  doc: DeckEditIndexNode
  byId: Map<string, DeckEditIndexNode>
  outline: ParsedDeckOutline
}

export function buildDeckEditIndex(source: string): DeckEditIndex

export function commitDeckOutlineSource(options: {
  fetchImpl?: typeof fetch
  url: string
  file: string
  expectedRevision: string
  nextSource: string
  editedBy?: string
}): Promise<DeckOutlineCommitResult>

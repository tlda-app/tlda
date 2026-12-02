export interface TexOutlineOptions {
  section?: string | number | null
  depth?: 1 | 2 | 3 | 4 | 5
  lock?: 'moves' | 'none'
}

interface Span { start: number; end: number }
interface IdentifiedSpan extends Span { id: string }
export interface TexOutlineSentence extends IdentifiedSpan {
  kind: 'sentence' | 'display'
  notes: Array<IdentifiedSpan & { kind: 'note' }>
  opaque?: boolean
  clauses?: Array<IdentifiedSpan & { notes: TexOutlineSentence['notes'] }>
}
export interface TexOutlineParagraph extends IdentifiedSpan {
  kind: 'paragraph'
  handle?: (Span & { text: string; valueStart: number }) | null
  children: TexOutlineSentence[]
}
export interface TexOutlineHeading extends IdentifiedSpan {
  kind: 'heading' | 'environment'
  rank: number
  openEnd: number
  title?: Span & { text: string }
  label?: string
  env?: string
  close?: Span
  children: Array<TexOutlineHeading | TexOutlineParagraph>
}
export interface TexOutlineRoot extends IdentifiedSpan {
  kind: 'root'
  children: Array<TexOutlineHeading | TexOutlineParagraph>
}
export interface TexOutlineEdit extends TexOutlineOptions {
  baseSource: string
  editedOutlineMarkdown: string
  allowLockedEdit?: boolean
}
interface TextEdit { id: string; before: string; after: string }
export interface TexOutlinePreview {
  ok: boolean
  nextSource: string | null
  structural: {
    moved: Array<{ id: string; parent: string }>
    deleted: string[]
    inserted: Array<{ line: number; text: string }>
  }
  textEdits: TextEdit[]
  lockViolations: TextEdit[]
  errors: string[]
}
export function parseTexOutline(source: string, options?: Pick<TexOutlineOptions, 'section'>): TexOutlineRoot
export function formatEditableTexOutline(source: string, options?: TexOutlineOptions, preparedRoot?: TexOutlineRoot): string
export function previewTexOutlineEdits(options: TexOutlineEdit, preparedRoot?: TexOutlineRoot): TexOutlinePreview
export function applyTexOutlineEdits(options: TexOutlineEdit, preparedRoot?: TexOutlineRoot): string
export function texOutlineEditorData(source: string, options: TexOutlineOptions, root: TexOutlineRoot): {
  source: string; spans: Record<string, [number, number]>; body: string
}

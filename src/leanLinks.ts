import type { Editor, TLDefaultColorStyle, TLHighlightShape, TLShape, TLShapeId, TLShapePartial } from 'tldraw'
import { htmlIframeElements } from './htmlIframeRegistry'

// Correspondences between the paper and its Lean, made with the ordinary
// highlighter and the app's own colour meanings (highlightFeedback.ts):
//
// - blue (note / reference) is the linking colour. Highlight a span on the
//   paper, then a span in a Paper ⇄ Lean section (either order): the two are
//   linked as a numbered pair and both turn green (approve: a match).
// - Recolouring either end yellow (question / unsure: not quite) or red
//   (reject: mismatch), or back to green, recolours its partner.
// - Hovering either end outlines the other.
// - A pair lapses when either end's text is no longer found (the paper's TeX
//   source, or the current Lean section): both ends turn grey until
//   recoloured, which confirms the pair again.
//
// The link lives in each highlight's meta, so it is stored, synced and undone
// with the highlight itself.

export const LINKING_COLOR: TLDefaultColorStyle = 'blue'
const JUDGED: Record<string, LeanLink['judged']> = { green: 'match', yellow: 'not-quite', red: 'mismatch' }
const COLOR_OF: Record<LeanLink['judged'], TLDefaultColorStyle> = { match: 'green', 'not-quite': 'yellow', mismatch: 'red' }
const LAPSED_COLOR: TLDefaultColorStyle = 'grey'

export type LeanLinkSide = 'paper' | 'lean'
// A type, not an interface: it is stored as JSON in a shape's meta.
export type LeanLink = {
  pair: string; number: number; partner: TLShapeId; side: LeanLinkSide
  judged: 'match' | 'not-quite' | 'mismatch'; lapsed?: boolean
  /** What this end read when it was linked or last confirmed: its source
   *  lines (the paper's TeX, or the Lean section's lines), compared later. */
  read: ReadLine[]
}
export type ReadLine = { file: string; line: number; content: string }
export type ReadSource = (file: string) => Promise<string>

type Meta = Record<string, any>
const metaOf = (shape: TLShape | undefined) => (shape?.meta || {}) as Meta
const colorOf = (shape: TLShape | undefined) => String((shape?.props as { color?: string } | undefined)?.color || '')
export const linkOf = (shape: TLShape | undefined): LeanLink | null => (metaOf(shape).leanLink as LeanLink | undefined) || null

/** Write a highlight's colour and its link (null removes it), keeping the rest of its meta. */
function setHighlight(editor: Editor, shape: TLShape, { color, link }: { color?: TLDefaultColorStyle; link: LeanLink | null }) {
  const { leanLink: _, ...rest } = metaOf(shape)
  const partial: TLShapePartial<TLHighlightShape> = {
    id: shape.id, type: 'highlight',
    ...(color ? { props: { color } } : {}),
    meta: link ? { ...rest, leanLink: link } : rest,
  }
  editor.updateShape(partial)
}

/** Which side a snapped highlight is on: a paper page, a Paper ⇄ Lean section, or neither. */
export function sideOf(editor: Editor, shape: TLShape): LeanLinkSide | null {
  const meta = metaOf(shape)
  if (meta.htmlPageShapeId) {
    const page = editor.getShape(meta.htmlPageShapeId as TLShapeId)
    return /-paper-lean\//.test(String((page?.props as { url?: string } | undefined)?.url || '')) ? 'lean' : null
  }
  if (meta.pageShapeId) return (editor.getShape(meta.pageShapeId as TLShapeId)?.type as string) === 'svg-page' ? 'paper' : null
  return null
}

/** Text compared for lapsing: whitespace-insensitive. */
const squash = (text: string) => String(text || '').replace(/\s+/g, '')
const lineOf = (text: string, line: number) => String(text).split('\n')[line - 1] ?? ''

type Attributed = { file?: string; line?: number; content?: string; text?: string; highlighted?: boolean }
/** The source lines a snap attributed to a highlight: the highlighted ones where it marked any. */
function attributed(shape: TLShape): Attributed[] {
  const all = (metaOf(shape).sourceLines || []) as Attributed[]
  return all.some(line => line.highlighted) ? all.filter(line => line.highlighted) : all
}

/** The Lean section a highlight is on, as rendered now: its lines by data-source-line. */
function sectionLines(shape: TLShape): Map<number, string> | null {
  const page = metaOf(shape).htmlPageShapeId as string | undefined
  const doc = page ? htmlIframeElements.get(page)?.contentDocument : null
  if (!doc) return null
  const lines = new Map<number, string>()
  for (const el of doc.querySelectorAll('[data-source-line]')) {
    const n = Number(el.getAttribute('data-source-line'))
    if (Number.isSafeInteger(n) && !lines.has(n)) lines.set(n, (el as HTMLElement).innerText ?? el.textContent ?? '')
  }
  return lines
}

/**
 * What an end reads now. A paper end: its attributed lines in the current TeX
 * source. A Lean end: its attributed lines in the Lean section on the canvas.
 * Null when that cannot be read now (a source that does not answer, a section
 * not rendered): nothing is concluded from it.
 */
export async function readNow(shape: TLShape, side: LeanLinkSide, readSource: ReadSource): Promise<ReadLine[] | null> {
  const lines = attributed(shape).filter(line => Number.isSafeInteger(line.line))
  if (side === 'lean') {
    const now = sectionLines(shape)
    if (!now) return null
    return lines.map(line => ({ file: String(line.file || ''), line: line.line!, content: now.get(line.line!) ?? '' }))
  }
  const out: ReadLine[] = []
  const files = new Map<string, Promise<string | null>>()
  for (const line of lines) {
    if (!line.file) continue
    if (!files.has(line.file)) files.set(line.file, readSource(line.file).catch(() => null))
    const text = await files.get(line.file)!
    if (text === null) return null
    out.push({ file: line.file, line: line.line!, content: lineOf(text, line.line!) })
  }
  return out
}

/** Whether an end still reads as it did: each line's content is still there. */
function stillReads(read: ReadLine[], now: ReadLine[] | null, whole: string | null) {
  if (!now && whole === null) return true
  return read.every(line => {
    if (!squash(line.content)) return true
    if (whole !== null) return squash(whole).includes(squash(line.content))
    return now!.some(other => squash(other.content).includes(squash(line.content)))
  })
}

export function installLeanLinks(editor: Editor, readSource: ReadSource) {
  let pending: TLShapeId | null = null
  let writing = false
  let hinted: TLShapeId | null = null
  const write = (fn: () => void) => { writing = true; try { editor.run(fn) } finally { writing = false } }
  const nextNumber = () => 1 + Math.max(0, ...editor.getCurrentPageShapes().map(s => linkOf(s)?.number || 0))
  // What a snap attributed, as it was read at that moment.
  const asRead = (shape: TLShape): ReadLine[] => attributed(shape).filter(line => line.file !== undefined || line.line !== undefined)
    .map(line => ({ file: String(line.file || ''), line: Number(line.line) || 0, content: String(line.content ?? line.text ?? '') }))

  const pair = (a: TLShape, b: TLShape) => {
    const pairId = `${a.id}|${b.id}`
    const number = nextNumber()
    write(() => {
      for (const [self, other] of [[a, b], [b, a]] as const) {
        const link: LeanLink = { pair: pairId, number, partner: other.id, side: sideOf(editor, self)!, judged: 'match', read: asRead(self) }
        setHighlight(editor, self, { color: COLOR_OF.match, link })
      }
    })
  }

  // Confirming a pair takes what both ends read now as what they are compared with.
  const confirm = async (ids: TLShapeId[]) => {
    for (const id of ids) {
      const shape = editor.getShape(id)
      const link = linkOf(shape)
      if (!shape || !link) continue
      const now = await readNow(shape, link.side, readSource)
      const current = editor.getShape(id)
      const still = linkOf(current)
      if (!now || !current || !still || still.pair !== link.pair) continue
      write(() => setHighlight(editor, current, { link: { ...still, read: now } }))
    }
  }

  const onChange = (before: TLShape, after: TLShape) => {
    if (writing || (after.type as string) !== 'highlight') return
    const link = linkOf(after)
    if (link) {
      // A recoloured end carries its partner with it, and confirms the pair.
      const judged = JUDGED[colorOf(after)]
      if (!judged || colorOf(before) === colorOf(after)) return
      const partner = editor.getShape(link.partner)
      const other = linkOf(partner)
      write(() => {
        setHighlight(editor, after, { link: { ...link, judged, lapsed: false } })
        if (partner && other) setHighlight(editor, partner, { color: COLOR_OF[judged], link: { ...other, judged, lapsed: false } })
      })
      if (link.lapsed || other?.lapsed) void confirm(partner ? [after.id, partner.id] : [after.id])
      return
    }
    if (colorOf(after) !== LINKING_COLOR) return
    // Wait until the snap has said where the highlight is.
    const side = sideOf(editor, after)
    if (!side || pending === after.id) return
    const waiting = pending ? editor.getShape(pending) : undefined
    if (waiting && !linkOf(waiting) && colorOf(waiting) === LINKING_COLOR && sideOf(editor, waiting) && sideOf(editor, waiting) !== side) {
      pending = null
      pair(waiting, after)
      return
    }
    pending = after.id
  }

  const onDelete = (shape: TLShape) => {
    if (pending === shape.id) pending = null
    const link = linkOf(shape)
    if (!link || writing) return
    const partner = editor.getShape(link.partner)
    if (!partner || linkOf(partner)?.pair !== link.pair) return
    // The other end goes back to waiting for a partner.
    write(() => setHighlight(editor, partner, { color: LINKING_COLOR, link: null }))
  }

  // Hovering either end outlines the other.
  const onHover = () => {
    const hovered = editor.getHoveredShapeId()
    const partner = hovered ? linkOf(editor.getShape(hovered))?.partner ?? null : null
    if (partner === hinted) return
    hinted = partner
    editor.setHintingShapes(partner ? [partner] : [])
  }

  const stops = [
    editor.store.sideEffects.registerAfterChangeHandler('shape', onChange),
    editor.store.sideEffects.registerAfterDeleteHandler('shape', onDelete),
    editor.store.sideEffects.registerAfterChangeHandler('instance_page_state', onHover),
  ]
  return () => stops.forEach(stop => stop())
}

/**
 * Mark pairs whose ends no longer read as they did when linked or last
 * confirmed: a paper end against its TeX source, a Lean end against the Lean
 * section on the canvas. A lapsed pair turns grey on both ends. An end that
 * cannot be read now concludes nothing.
 */
export async function checkLeanLinks(editor: Editor, readSource: ReadSource) {
  const linked = editor.getCurrentPageShapes().filter(shape => (shape.type as string) === 'highlight' && linkOf(shape) && !linkOf(shape)!.lapsed)
  const lapsed = new Set<string>()
  const files = new Map<string, Promise<string | null>>()
  const whole = (file: string) => {
    if (!files.has(file)) files.set(file, readSource(file).catch(() => null))
    return files.get(file)!
  }
  for (const shape of linked) {
    const link = linkOf(shape)!
    if (link.side === 'paper') {
      // A paper line may move; it lapses when its text is gone from the file.
      for (const line of link.read) {
        const text = line.file ? await whole(line.file) : null
        if (text !== null && !stillReads([line], null, text)) { lapsed.add(link.pair); break }
      }
    } else {
      // A Lean end lapses when a line it read is in no line of the section now.
      const section = sectionLines(shape)
      const now = section && [...section].map(([line, content]) => ({ file: '', line, content }))
      if (now && !stillReads(link.read, now, null)) lapsed.add(link.pair)
    }
  }
  if (!lapsed.size) return 0
  editor.run(() => {
    for (const shape of linked) {
      const link = linkOf(shape)!
      if (!lapsed.has(link.pair)) continue
      setHighlight(editor, shape, { color: LAPSED_COLOR, link: { ...link, lapsed: true } })
    }
  })
  return lapsed.size
}

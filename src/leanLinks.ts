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
  text: string; judged: 'match' | 'not-quite' | 'mismatch'; lapsed?: boolean
}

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

export function installLeanLinks(editor: Editor) {
  let pending: TLShapeId | null = null
  let writing = false
  let hinted: TLShapeId | null = null
  const write = (fn: () => void) => { writing = true; try { editor.run(fn) } finally { writing = false } }
  const nextNumber = () => 1 + Math.max(0, ...editor.getCurrentPageShapes().map(s => linkOf(s)?.number || 0))

  const pair = (a: TLShape, b: TLShape) => {
    const pairId = `${a.id}|${b.id}`
    const number = nextNumber()
    write(() => {
      for (const [self, other] of [[a, b], [b, a]] as const) {
        const link: LeanLink = { pair: pairId, number, partner: other.id, side: sideOf(editor, self)!, text: String(metaOf(self).highlightText || ''), judged: 'match' }
        setHighlight(editor, self, { color: COLOR_OF.match, link })
      }
    })
  }

  const onChange = (before: TLShape, after: TLShape) => {
    if (writing || (after.type as string) !== 'highlight') return
    const link = linkOf(after)
    if (link) {
      // A recoloured end carries its partner with it, and confirms a lapsed pair.
      const judged = JUDGED[colorOf(after)]
      if (!judged || colorOf(before) === colorOf(after)) return
      const partner = editor.getShape(link.partner)
      write(() => {
        setHighlight(editor, after, { link: { ...link, judged, lapsed: false, text: String(metaOf(after).highlightText || link.text) } })
        const other = linkOf(partner)
        if (partner && other) setHighlight(editor, partner, { color: COLOR_OF[judged], link: { ...other, judged, lapsed: false, text: String(metaOf(partner).highlightText || other.text) } })
      })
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
 * Mark pairs whose ends no longer read as they did when linked: the paper end
 * against the TeX source its lines came from, the Lean end against the Lean
 * section now on the canvas. A lapsed pair turns grey on both ends.
 */
export async function checkLeanLinks(editor: Editor, readSource: (file: string) => Promise<string>) {
  const linked = editor.getCurrentPageShapes().filter(shape => (shape.type as string) === 'highlight' && linkOf(shape) && !linkOf(shape)!.lapsed)
  const sources = new Map<string, Promise<string | null>>()
  const source = (file: string) => {
    if (!sources.has(file)) sources.set(file, readSource(file).catch(() => null))
    return sources.get(file)!
  }
  const lapsed = new Set<string>()
  for (const shape of linked) {
    const link = linkOf(shape)!
    if (link.side === 'paper') {
      // The source lines the snap attributed: the highlighted ones where it
      // marked any, each line's text as `content` (older entries: `text`).
      const all = (metaOf(shape).sourceLines || []) as Array<{ file?: string; content?: string; text?: string; highlighted?: boolean }>
      const lines = all.some(line => line.highlighted) ? all.filter(line => line.highlighted) : all
      for (const line of lines) {
        const wanted = line.content ?? line.text
        if (!line.file || !wanted?.trim()) continue
        const text = await source(line.file)
        if (text !== null && !squash(text).includes(squash(wanted))) { lapsed.add(link.pair); break }
      }
    } else {
      const page = metaOf(shape).htmlPageShapeId as string | undefined
      const body = page ? htmlIframeElements.get(page)?.contentDocument?.body?.innerText : undefined
      if (body !== undefined && !squash(body).includes(squash(link.text))) lapsed.add(link.pair)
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

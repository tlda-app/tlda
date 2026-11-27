import { createShapeId } from 'tldraw'
import { LEAN_FONT } from './paperLeanSource'

// A Lean citation's card, wherever a paper is read: the published reader and
// the workspace's paper pages.

// A card is one citation: its page, the snapshot-relative Lean file, the cited
// range and the label. Two files citing one label at one line are two cards.
// A claim with a Lean endpoint also has its interface card: the same citation,
// shown as its Lean statement and status rather than as the source.
// A claim's author mapping opens the other project's passage the snapshot
// carries for it: `upstream` names it as project:label.
export interface CardKey { page: string; path: string; line: number; endLine?: number; label: string; view?: 'interface' | 'upstream'; upstream?: string }
export const cardId = (card: CardKey) => createShapeId(`paper-lean-${encodeURIComponent([card.page, card.path, card.line, card.endLine ?? '', card.label, ...(card.view ? [card.view] : []), ...(card.upstream ? [card.upstream] : [])].join('|'))}`)

// A card opens beside the paper, clear of any card already open there: a
// second card for one passage goes beside it, not over it.
export function besideOpenCards(right: number, top: number, size: { w: number; h: number }, open: { x: number; y: number; maxX: number; maxY: number }[]) {
  for (let moved = true; moved;) {
    moved = false
    for (const bounds of open) {
      if (right < bounds.maxX + 24 && right + size.w + 24 > bounds.x && top < bounds.maxY && top + size.h > bounds.y) { right = bounds.maxX + 24; moved = true }
    }
  }
  return right
}

let measuring: CanvasRenderingContext2D | null = null
// Width of text in the card's code font, in the card's own pixels.
export function textWidth(text: string) {
  measuring ??= document.createElement('canvas').getContext('2d')
  if (!measuring) return 0
  measuring.font = LEAN_FONT
  return measuring.measureText(text).width
}

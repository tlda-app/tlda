import { useCallback, useState, type ReactNode } from 'react'
import { createShapeId } from 'tldraw'
import type { ReadingEntry } from '../leanReading'
import { LEAN_FONT, leanQuoteWarning } from './paperLeanSource'
import './paperLean.css'

// A Lean citation as a paper shows it, wherever the paper is read: the
// published reader and the workspace's paper pages.

// A card is one citation: its page, the snapshot-relative Lean file, the cited
// range and the label. Two files citing one label at one line are two cards.
export interface CardKey { page: string; path: string; line: number; endLine?: number; label: string }
export const cardId = (card: CardKey) => createShapeId(`paper-lean-${encodeURIComponent([card.page, card.path, card.line, card.endLine ?? '', card.label].join('|'))}`)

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

// A link sits just past its page's right edge. Where that edge is at or past
// the screen's right edge (a phone reading the page at full width), the link
// stays inside the screen over the page's margin rather than off it. A page
// panned off to the left takes its links with it.
export function CitationGroup({ left, top, viewportWidth, children }: { left: number; top: number; viewportWidth: number; children: ReactNode }) {
  const [width, setWidth] = useState(0)
  const measure = useCallback((group: HTMLDivElement | null) => { if (group) setWidth(group.offsetWidth) }, [])
  return <div ref={measure} className="paper-lean-citation-group"
    style={{ left: left > viewportWidth - width - 4 ? Math.max(4, viewportWidth - width - 4) : left, top }}>{children}</div>
}

export function CitationLink({ entry, name, refusal, tabbable, onOpen, block }: { entry: ReadingEntry; name: string | null; refusal: string | null; tabbable: boolean; onOpen: () => void
  /** The workspace's preview eye finds its citation by this. */
  block?: number }) {
  const warning = refusal || leanQuoteWarning(entry.status)
  return <button type="button" className="paper-lean-citation" disabled={!!refusal} data-label={entry.label} data-path={entry.path} tabIndex={tabbable ? 0 : -1}
    {...(block === undefined ? {} : { 'data-block': block })}
    title={[name, `${entry.path}, lines ${entry.startLine}–${entry.endLine}`, warning].filter(Boolean).join(' · ')} onClick={onOpen}>
    {name ? `Lean · ${name}` : 'Lean'}{warning && <span className="paper-lean-warning" role="note" aria-label={warning}> &#9888;</span>}
  </button>
}

let measuring: CanvasRenderingContext2D | null = null
// Width of text in the card's code font, in the card's own pixels.
export function textWidth(text: string) {
  measuring ??= document.createElement('canvas').getContext('2d')
  if (!measuring) return 0
  measuring.font = LEAN_FONT
  return measuring.measureText(text).width
}

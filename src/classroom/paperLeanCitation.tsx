import { useCallback, useState, type ReactNode } from 'react'
import type { ReadingEntry } from '../leanReading'
import { leanQuoteWarning } from './paperLeanSource'
import './paperLean.css'

// A Lean citation as a paper shows it, wherever the paper is read: the
// published reader and the workspace's paper pages.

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

// A citation link's own words: what it shows, besides a warning mark.
export const citationText = (name: string | null) => name ? `Lean · ${name}` : 'Lean'

export function CitationLink({ entry, name, refusal, tabbable, onOpen, block }: { entry: ReadingEntry; name: string | null; refusal: string | null; tabbable: boolean; onOpen: () => void
  /** The workspace's preview eye finds its citation by this. */
  block?: number }) {
  const warning = refusal || leanQuoteWarning(entry.status)
  return <button type="button" className="paper-lean-citation" disabled={!!refusal} data-label={entry.label} data-path={entry.path} tabIndex={tabbable ? 0 : -1}
    {...(block === undefined ? {} : { 'data-block': block })}
    title={[name, `${entry.path}, lines ${entry.startLine}–${entry.endLine}`, warning].filter(Boolean).join(' · ')} onClick={onOpen}>
    {citationText(name)}{warning && <span className="paper-lean-warning" role="note" aria-label={warning}> &#9888;</span>}
  </button>
}

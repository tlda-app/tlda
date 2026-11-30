import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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

// A claim's name, short, for a compact row: "Theorem 1" is "Thm 1".
const SHORT_KIND: Record<string, string> = { Theorem: 'Thm', Lemma: 'Lem', Proposition: 'Prop', Corollary: 'Cor', Definition: 'Def' }
export function shortName(name: string) {
  const [, kind, rest] = name.match(/^(\S+)\s+(.+)$/) || []
  return kind && SHORT_KIND[kind] ? `${SHORT_KIND[kind]} ${rest}` : name
}

// Citations of nearby passages, merged into one row, drawn compactly: the
// prefix once, then one link per citation, so the row is no wider than one
// full link. Its right edge is held at `right`; like a single link, it goes
// off the screen's left edge with its page. Its width is measured after every
// render, before it is painted: a member that gains a warning mark widens it,
// and its right edge stays put.
export function CompactCitationGroup({ right, top, children }: { right: number; top: number; children: ReactNode }) {
  const [width, setWidth] = useState(0)
  const group = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const measured = group.current?.offsetWidth ?? 0
    if (measured !== width) setWidth(measured)
  })
  return <div ref={group} className="paper-lean-citation-group paper-lean-citation-compact" style={{ left: right - width, top }}>
    <span className="paper-lean-citation-prefix" aria-hidden="true">Lean · </span>{children}</div>
}

// Citations that cannot sit beside their page (a phone reading the page at
// full width): one short "Lean" link per citation, stacked down the page's
// right margin, level with the passage, so no link is drawn across the
// paper's text. Each keeps its claim's name in its title and label.
export function MarginCitationGroup({ right, top, children }: { right: number; top: number; children: ReactNode }) {
  return <div className="paper-lean-citation-group paper-lean-citation-margin" style={{ right, top }}>{children}</div>
}

// One citation in a compact row: its own link, at least 24 px each way,
// named for its claim, with the warning mark a single link shows.
export function CitationMember({ entry, name, text, refusal, tabbable, onOpen }: { entry: ReadingEntry; name: string | null; text: string; refusal: string | null; tabbable: boolean; onOpen: () => void }) {
  const warning = refusal || leanQuoteWarning(entry.status)
  return <button type="button" className="paper-lean-citation paper-lean-citation-member" disabled={!!refusal} data-label={entry.label} data-path={entry.path} tabIndex={tabbable ? 0 : -1}
    aria-label={`Open Lean for ${name || entry.label}${warning ? ` (${warning})` : ''}`}
    title={[name, `${entry.path}, lines ${entry.startLine}–${entry.endLine}`, warning].filter(Boolean).join(' · ')} onClick={onOpen}>
    {text}{warning && <span className="paper-lean-warning" role="note" aria-label={warning}> &#9888;</span>}
  </button>
}

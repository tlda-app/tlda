import { useEffect, useMemo, useRef, useState } from 'react'
import type { MergeView } from '@codemirror/merge'
import {
  commitDeckOutlineSource,
  formatEditableDeckOutline,
  formatEditableDeckOutlineEntry,
  parseDeckOutline,
  setDeckEntryLibrary,
  type DeckOutlineItem,
  type DeckOutlineSlideNode,
} from '../shared/deck-outline.mjs'
import { getDeviceId, getHumanId } from './fleet/fleet-data.mjs'
import { resolveBrowserEditorActor } from '../shared/browser-editor-actor.mjs'
import { lazyModule, useLazyModule } from './lazyModule'
import { deckSourceCommitUrl } from './deckOutlineSources'
import type { OutlinePeekTarget } from './DeckOutlineEdit'
import type { OutlineDepth } from './DeckOutlineView'

const outlineEditorModule = lazyModule(() => import('./deckOutlineCodeMirror'))

type LibraryFilter = 'all' | 'figures' | 'unplaced'

function allSlides(source: string) {
  const outline = parseDeckOutline({ source })
  const seen = new Set<number>()
  return [...outline.orphanSlides, ...outline.sections.flatMap(sec => sec.slides), ...outline.librarySlides]
    .filter(slide => !seen.has(slide.sourceLine) && seen.add(slide.sourceLine))
    .sort((a, b) => a.sourceLine - b.sourceLine)
}

function figureItems(items: DeckOutlineItem[]): DeckOutlineItem[] {
  return items.flatMap(item => [
    ...(item.kind === 'figure' ? [item] : []),
    ...figureItems(item.frameItems || []),
    ...figureItems(item.children || []),
  ])
}

interface LibraryPanelProps {
  projectName: string
  sourceFile: string
  live: { source: string; revision: string }
  onCommitted: (revision: string | null) => void
  peek: (anchor: HTMLElement, target: OutlinePeekTarget) => void
  endPeek: (event?: MouseEvent) => void
  renderRich: (text: string) => string
}

/** Every slide of the deck, placed or in the library, with a one-click toggle. */
export function DeckOutlineLibraryPanel({ projectName, sourceFile, live, onCommitted, peek, endPeek, renderRich }: LibraryPanelProps) {
  const [filter, setFilter] = useState<LibraryFilter>('all')
  const [pending, setPending] = useState<{ id: string; locked?: boolean; message?: string; busy?: boolean } | null>(null)
  const slides = useMemo(() => allSlides(live.source), [live.source])
  const shown = slides.filter(slide =>
    filter === 'all' ? true : filter === 'unplaced' ? slide.library : figureItems(slide.items).length > 0 || slide.backing.figureCount > 0)

  const toggle = async (slide: DeckOutlineSlideNode, allowLockedEdit = false) => {
    const result = setDeckEntryLibrary(live.source, slide.id, !slide.library, { allowLockedEdit })
    if (!result.ok || result.nextSource === null) {
      if (result.lockViolations.length && !allowLockedEdit) {
        setPending({ id: slide.id, locked: true, message: `“${slide.title}” is locked: ${result.lockViolations[0].reason}.` })
      } else {
        setPending({ id: slide.id, message: result.errors.join(' ') || 'This change cannot be made from the library view.' })
      }
      return
    }
    setPending({ id: slide.id, busy: true })
    const outcome = await commitDeckOutlineSource({
      url: deckSourceCommitUrl(projectName),
      file: sourceFile,
      expectedRevision: live.revision,
      nextSource: result.nextSource,
      editedBy: resolveBrowserEditorActor({
        search: typeof window !== 'undefined' ? window.location.search : '',
        fallback: getHumanId() || getDeviceId() || 'deck-outline-library',
      }),
    }).catch(err => ({ ok: false, stale: false, error: err instanceof Error ? err.message : String(err) }))
    if (outcome.ok) {
      setPending(null)
      onCommitted('revision' in outcome ? outcome.revision ?? null : null)
    } else if (outcome.stale) {
      setPending({ id: slide.id, message: 'The deck changed since this view loaded; nothing was written. It is reloading — try again.' })
      onCommitted(null)
    } else {
      setPending({ id: slide.id, message: `The change was refused: ${outcome.error}. Nothing was written.` })
    }
  }

  const placedCount = slides.filter(s => !s.library).length
  return (
    <div className="deck-outline-library">
      <div className="deck-outline-edit-toolbar">
        <span className="deck-outline-edit-hint">
          {slides.length} slides: {placedCount} placed, {slides.length - placedCount} in the library. Library slides are not built into the deck, so they show as text; hover a placed slide to see it rendered.
        </span>
        <div className="deck-outline-depth-group" role="group" aria-label="Library filter">
          {(['all', 'figures', 'unplaced'] as LibraryFilter[]).map(f => (
            <button
              key={f}
              type="button"
              className={`deck-outline-depth-btn deck-outline-depth-btn--wide${filter === f ? ' deck-outline-depth-btn--active' : ''}`}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
            >
              {f === 'all' ? 'All' : f === 'figures' ? 'Figures' : 'Unplaced only'}
            </button>
          ))}
        </div>
      </div>
      <div className="deck-outline-library-grid">
        {shown.map(slide => {
          const frames = slide.items.filter(item => item.kind === 'r-stack-frame')
          const figures = figureItems(slide.items)
          const beats = slide.items.filter(item => item.kind !== 'r-stack-frame').slice(0, 3)
          const state = pending?.id === slide.id ? pending : null
          return (
            <article
              key={`${slide.id}:${slide.sourceLine}`}
              className={`deck-outline-card${slide.library ? ' deck-outline-card--library' : ''}`}
              onMouseEnter={e => peek(e.currentTarget, { key: null, id: slide.id })}
              onMouseLeave={e => endPeek(e.nativeEvent)}
            >
              <header className="deck-outline-card-head">
                <span className="deck-outline-card-title" dangerouslySetInnerHTML={{ __html: renderRich(slide.title) }} />
                <span className={`deck-outline-badge ${slide.library ? 'deck-outline-badge--library' : 'deck-outline-badge--placed'}`}>
                  {slide.library ? 'In library' : `Placed${slide.slideNumber ? ` · slide ${slide.slideNumber}` : ''}`}
                </span>
                {slide.locked && <span className="deck-outline-badge deck-outline-badge--locked">Locked</span>}
                {slide.empty && <span className="deck-outline-badge deck-outline-badge--empty">Empty</span>}
              </header>
              {slide.sectionTitle && <div className="deck-outline-card-section" dangerouslySetInnerHTML={{ __html: renderRich(slide.sectionTitle) }} />}
              {figures.length > 0 && (
                <ul className="deck-outline-card-figures">
                  {figures.slice(0, 4).map((fig, i) => <li key={i} dangerouslySetInnerHTML={{ __html: renderRich(fig.text) }} />)}
                </ul>
              )}
              {beats.length > 0 && (
                <ul className="deck-outline-card-beats">
                  {beats.map((beat, i) => <li key={i} dangerouslySetInnerHTML={{ __html: renderRich(beat.kind === 'bullet' ? beat.text : `${beat.tag ?? ''} ${beat.text}`) }} />)}
                </ul>
              )}
              {frames.length > 1 && (
                <div className="deck-outline-card-frames" aria-label="Frames">
                  <span>{frames.length} frames</span>
                  {frames.map(frame => {
                    const index = slide.items.indexOf(frame) + 1
                    return (
                      <button
                        key={index}
                        type="button"
                        className="deck-outline-frame-chip"
                        onMouseEnter={e => { e.stopPropagation(); peek(e.currentTarget, { key: null, id: `${slide.id}:${index}` }) }}
                        onMouseLeave={e => endPeek(e.nativeEvent)}
                        title={frame.text}
                      >
                        {frame.frameNumber}
                      </button>
                    )
                  })}
                </div>
              )}
              <footer className="deck-outline-card-actions">
                {state?.message && <div className="deck-outline-card-message" role="alert">{state.message}</div>}
                {state?.locked ? (
                  <>
                    <button type="button" className="deck-outline-jump-btn" onClick={() => void toggle(slide, true)}>Change it anyway</button>
                    <button type="button" className="deck-outline-jump-btn" onClick={() => setPending(null)}>Cancel</button>
                  </>
                ) : (
                  <button type="button" className="deck-outline-jump-btn" disabled={Boolean(state?.busy)} onClick={() => void toggle(slide)}>
                    {state?.busy ? 'Saving…' : slide.library ? 'Place in outline' : 'Move to library'}
                  </button>
                )}
              </footer>
            </article>
          )
        })}
      </div>
    </div>
  )
}

function stripIds(md: string) {
  return md
    .split('\n')
    .map(line => line.replace(/[ \t]*\{([^{}]*)\}[ \t]*$/, (_m, inner: string) => {
      const kept = inner.split(/\s+/).filter(t => t === '.library' || t === '.locked')
      return kept.length ? ` {${kept.join(' ')}}` : ''
    }))
    .join('\n')
}

interface DiffPanelProps {
  versionLabel: string | null
  versionSource: string | null
  /** Provenance key that names the selected version for a copy (`@<rev>` or `@build-<hash>`). */
  versionKey: string | null
  liveSource: string
  depth: OutlineDepth
  onRestore: (text: string, replaceId: string | null, anchor: { afterId: string | null; sectionId: string | null }) => void
  renderRich: (text: string) => string
}

/** The selected version's outline beside the live outline, with restores into the draft. */
export function DeckOutlineDiffPanel({ versionLabel, versionSource, versionKey, liveSource, depth, onRestore, renderRich }: DiffPanelProps) {
  const { mod } = useLazyModule(outlineEditorModule)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const left = useMemo(() => (versionSource !== null ? stripIds(formatEditableDeckOutline(versionSource, { depth })) : ''), [versionSource, depth])
  const right = useMemo(() => stripIds(formatEditableDeckOutline(liveSource, { depth })), [liveSource, depth])
  useEffect(() => {
    if (!mod || !hostRef.current || versionSource === null) return
    const merge: MergeView = mod.createReadOnlyMerge(hostRef.current, left, right)
    return () => merge.destroy()
  }, [mod, left, right, versionSource])

  const changes = useMemo(() => {
    if (versionSource === null) return []
    const liveSlides = allSlides(liveSource)
    const liveById = new Map(liveSlides.map(slide => [slide.id, slide]))
    const liveTitles = new Set(liveSlides.map(slide => slide.title))
    const versionSlides = allSlides(versionSource)
    return versionSlides
      .map((slide, i) => {
        const afterId = versionSlides.slice(0, i).reverse().find(prev => liveById.has(prev.id))?.id ?? null
        const now = liveById.get(slide.id)
        // A slide whose id changed but whose title the live deck still has is a change, not a deletion.
        if (!now) return { slide, afterId, status: liveTitles.has(slide.title) ? 'retitled-id' as const : 'deleted' as const }
        if (now.rawSource.trimEnd() !== slide.rawSource.trimEnd()) return { slide, afterId, status: 'changed' as const }
        return null
      })
      .filter((c): c is { slide: DeckOutlineSlideNode; afterId: string | null; status: 'deleted' | 'changed' | 'retitled-id' } => c !== null)
  }, [versionSource, liveSource])

  if (versionSource === null) {
    return <div className="deck-outline-status">Pick a version from the version menu to compare its outline with the live deck.</div>
  }
  return (
    <div className="deck-outline-diff">
      <div className="deck-outline-edit-toolbar">
        <span className="deck-outline-edit-hint">{versionLabel} (left) and the live deck (right), at depth {depth}.</span>
      </div>
      {changes.length > 0 && (
        <ul className="deck-outline-diff-changes">
          {changes.map(({ slide, afterId, status }) => (
            <li key={slide.id}>
              <span className={`deck-outline-badge ${status === 'deleted' ? 'deck-outline-badge--empty' : 'deck-outline-badge--tag'}`}>
                {status === 'deleted' ? 'Not in the live deck' : status === 'changed' ? 'Changed since' : 'Changed since (different id)'}
              </span>{' '}
              <span dangerouslySetInnerHTML={{ __html: renderRich(slide.title) }} />
              <button
                type="button"
                className="deck-outline-jump-btn"
                onClick={() => {
                  const text = formatEditableDeckOutlineEntry(versionSource, slide.id, { depth, from: versionKey })
                  if (text) onRestore(text, status === 'changed' ? slide.id : null, { afterId, sectionId: slide.sectionId })
                }}
              >
                Restore to draft
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="deck-outline-diff-host deck-outline-diff-host--tall" ref={hostRef} />
    </div>
  )
}

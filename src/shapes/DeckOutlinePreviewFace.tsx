import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { stopEventPropagation } from 'tldraw'
import {
  parseDeckOutline,
  type DeckOutlineItem,
  type DeckOutlineNote,
  type DeckOutlineSectionNode,
  type DeckOutlineSlideNode,
} from '../../shared/deck-outline.mjs'
import { deckSlideHref } from '../deckOutlineSources'
import { SlidePicture } from '../SlidePicture'
import { createOutlineRichHtmlRenderer, extractQmdMacros, type KatexMacroMap } from '../deckOutlineRichText'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { getActiveMacros } from '../katexMacros'
import {
  deckPageRoutes,
  deckSlides,
  hideSlide,
  hideSlideUnlessIntoViewer,
  showAnySlidePreview,
  showSlide,
  slideForId,
  slideForSourceLine,
} from '../sourceSlideHover'
import { getHeadingLocks, type ScannedHeadingLock } from './source-editor-lock'
import type { EditorState } from '@codemirror/state'

export type PreviewOutlineDepth = 1 | 2 | 3 | 4

export interface DeckOutlinePreviewFaceProps {
  projectName: string
  sourceFile: string
  source: string
  editorState: EditorState | null
  depth: PreviewOutlineDepth
  showNotes: boolean
  /** Each built slide's picture under its title, like a storyboard. */
  showPictures?: boolean
  activeLine: number
  writable: boolean
  onEscape: (line: number) => void
  onEnterEditAtLine: (line: number, requiredDepth: 1 | 2 | 3 | 'raw') => void
  onToggleLockLine: (line: number) => void
  onJumpToDeckLine: (line: number) => void
}

export function DeckOutlinePreviewFace({
  projectName,
  sourceFile,
  source,
  editorState,
  depth,
  showNotes,
  showPictures = false,
  activeLine,
  writable,
  onEscape,
  onEnterEditAtLine,
  onToggleLockLine,
  onJumpToDeckLine,
}: DeckOutlinePreviewFaceProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [selectedLine, setSelectedLine] = useState(activeLine)

  useEffect(() => {
    setSelectedLine(activeLine)
  }, [activeLine])

  // Focus container on mount so Escape / i / j / k work immediately when entering Preview.
  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  const projectMacros = useProjectPreambleMacros(projectName)
  const macros = useMemo<KatexMacroMap>(() => {
    const active = (getActiveMacros?.() || {}) as Record<string, string>
    return {
      ...active,
      ...projectMacros,
      ...extractQmdMacros(source),
    }
  }, [projectMacros, source])

  const renderRich = useMemo(() => createOutlineRichHtmlRenderer(macros), [macros])

  const liveSlidesMeta = useMemo(() => {
    const routes = deckPageRoutes()
    const matchRoute = routes.find(r => r.includes(`/${encodeURIComponent(projectName)}/`)) || routes[0]
    if (!matchRoute) return []
    return deckSlides(matchRoute).map((s, index) => ({
      index,
      id: s.id,
      title: s.title,
    }))
  }, [projectName, source])

  const outline = useMemo(
    () => parseDeckOutline({ source, slides: liveSlidesMeta, sourceFile }),
    [source, liveSlidesMeta, sourceFile],
  )

  const locksByLine = useMemo(() => {
    const map = new Map<number, ScannedHeadingLock>()
    if (!editorState) return map
    for (const h of getHeadingLocks(editorState)) {
      map.set(h.lineNumber, h)
    }
    return map
  }, [editorState, source])

  // Determine the enclosing slide or section row for `selectedLine` so we highlight & scroll to it.
  const activeEntryLine = useMemo(() => {
    const allSlides = [
      ...outline.orphanSlides,
      ...outline.sections.flatMap(sec => sec.slides),
      ...outline.librarySlides,
    ]
    const slide = allSlides.find(s => selectedLine >= s.sourceLine && selectedLine <= s.endLine)
    if (depth >= 2 && slide) return slide.sourceLine
    const allSecs = [
      ...outline.sections,
      ...outline.library.filter((e): e is DeckOutlineSectionNode => e.kind === 'section'),
    ]
    const sec = allSecs.find(s => selectedLine >= s.sourceLine && selectedLine <= s.endLine)
    if (sec) return sec.sourceLine
    return slide?.sourceLine ?? selectedLine
  }, [outline, selectedLine, depth])

  // Auto-open Library group if cursor was inside a `.library` slide/section on entry.
  useEffect(() => {
    const inLib = outline.librarySlides.some(
      s => activeLine >= s.sourceLine && activeLine <= s.endLine,
    ) || outline.library.some(
      e => e.kind === 'section' && activeLine >= e.sourceLine && activeLine <= e.endLine,
    )
    if (inLib) setLibraryOpen(true)
  }, [activeLine, outline])

  useEffect(() => {
    const root = containerRef.current
    if (!root) return
    const target = root.querySelector<HTMLElement>(`[data-preview-line="${activeEntryLine}"]`)
    target?.scrollIntoView({ block: 'center' })
  }, [activeEntryLine])

  const hoverTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
    hideSlide()
  }, [])

  const triggerHoverPreview = (el: HTMLElement, slide: DeckOutlineSlideNode, fragmentStep?: number | null, delayMs = 260) => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
    const rect = el.getBoundingClientRect()
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null
      if (!slide.library) {
        const byLine = slideForSourceLine(sourceFile, slide.sourceLine)
        const href = deckSlideHref(projectName, sourceFile, slide.id)
        const byId = slideForId(href, slide.id)
        const found = byLine || byId
        if (found) {
          void showSlide(
            fragmentStep != null ? { ...found, step: fragmentStep } : found,
            rect,
            'source-editor',
          )
          return
        }
      }
      if (!projectName || !sourceFile) return
      const href = deckSlideHref(projectName, sourceFile, slide.id)
      const stepHref = fragmentStep != null && fragmentStep > 0 ? `${href}:frame-${fragmentStep + 1}` : href
      void showAnySlidePreview(stepHref, rect, 'source-editor')
    }, delayMs)
  }

  const endHoverPreview = (e: ReactMouseEvent) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    hideSlideUnlessIntoViewer(e.nativeEvent)
  }

  // The slide preview opens from this icon only, by resting on it or clicking
  // it. Passing over the rest of a row shows nothing.
  const renderPeekButton = (slide: DeckOutlineSlideNode, fragmentStep: number | null) => (
    <button
      type="button"
      className="fleet-outline-preview-peek"
      title="Preview this slide"
      aria-label="Preview this slide"
      onMouseEnter={e => triggerHoverPreview(e.currentTarget, slide, fragmentStep)}
      onMouseLeave={endHoverPreview}
      onClick={e => {
        e.stopPropagation()
        triggerHoverPreview(e.currentTarget, slide, fragmentStep, 0)
      }}
    >
      👁
    </button>
  )

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    stopEventPropagation(e)
    if (e.key === 'Escape') {
      e.preventDefault()
      hideSlide()
      onEscape(selectedLine)
      return
    }
    if (e.key === 'i' || e.key === 'Enter') {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      e.preventDefault()
      hideSlide()
      onEnterEditAtLine(selectedLine, depth >= 4 ? 'raw' : (Math.min(3, Math.max(1, depth)) as 1 | 2 | 3))
      return
    }
    if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault()
      const root = containerRef.current
      if (!root) return
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-preview-line]'))
      if (!rows.length) return
      const idx = rows.findIndex(r => Number(r.dataset.previewLine) === activeEntryLine)
      const delta = e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1
      const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, idx + delta))
      const nextLine = Number(rows[nextIdx].dataset.previewLine || selectedLine)
      setSelectedLine(nextLine)
      rows[nextIdx].scrollIntoView({ block: 'nearest' })
    }
  }

  const renderLockButton = (sourceLine: number, title: string, fallbackLocked: boolean) => {
    const info = locksByLine.get(sourceLine)
    const ownLocked = info ? info.ownLocked : fallbackLocked
    const inherited = info ? info.inheritedLocked && !info.ownLocked : false
    const isLocked = ownLocked || inherited
    const tip = !writable
      ? isLocked ? 'Locked (view only)' : 'Unlocked (view only)'
      : inherited
        ? `Locked by section “${info?.sectionTitle || 'section'}” — unlock on # section heading`
        : isLocked
          ? `Locked “${title}” — click to unlock`
          : `Click to lock “${title}”`
    return (
      <button
        type="button"
        className={`fleet-outline-preview-lock${isLocked ? ' is-locked' : ''}${inherited ? ' is-inherited' : ''}`}
        disabled={!writable}
        title={tip}
        aria-label={tip}
        onClick={e => {
          e.stopPropagation()
          if (!e.nativeEvent.isTrusted) return
          onToggleLockLine(sourceLine)
        }}
      >
        {isLocked ? '🔒' : '🔓'}
      </button>
    )
  }

  const renderItem = (slide: DeckOutlineSlideNode, item: DeckOutlineItem, itemLevel: number) => {
    const showChildren =
      item.kind === 'r-stack-frame'
        ? depth >= 3
        : depth >= 4 && item.children && item.children.length > 0
    const childList = item.kind === 'r-stack-frame' ? item.frameItems || [] : item.children || []
    const reqDepth: 1 | 2 | 3 | 'raw' = itemLevel >= 2 ? 'raw' : 3

    return (
      <li key={`${item.sourceLine}:${item.kind}:${item.frameNumber ?? ''}`} className="fleet-outline-preview-beat">
        <div
          className="fleet-outline-preview-beat-row"
          onClick={e => {
            e.stopPropagation()
            hideSlide()
            onEnterEditAtLine(item.sourceLine, reqDepth)
          }}
        >
          {item.tag && <span className="fleet-outline-preview-tag">{item.tag}</span>}
          <span
            className="fleet-outline-preview-beat-text"
            dangerouslySetInnerHTML={renderRich(item.text)}
          />
          {item.fragmentStep != null && renderPeekButton(slide, item.fragmentStep)}
        </div>
        {showChildren && childList.length > 0 && (
          <ul className="fleet-outline-preview-subbeats">
            {childList.map(child => renderItem(slide, child, itemLevel + 1))}
          </ul>
        )}
      </li>
    )
  }

  const renderNotes = (notes: DeckOutlineNote[]) => {
    if (!showNotes || notes.length === 0) return null
    const allBlocks = notes.flatMap(n =>
      n.blocks && n.blocks.length > 0
        ? n.blocks
        : [{
            kind: 'note' as const,
            version: null,
            source: null,
            id: null,
            text: n.text,
            raw: n.raw,
            innerRaw: n.raw,
            sourceLine: n.sourceLine,
            endLine: n.endLine,
          }],
    )
    return (
      <div className="fleet-outline-preview-notes">
        {allBlocks.map((block, idx) => (
          <div
            key={`${block.sourceLine}:${idx}`}
            className={`fleet-outline-preview-note-block${block.kind === 'discussion' ? ' is-discussion' : ''}`}
            onClick={e => {
              e.stopPropagation()
              hideSlide()
              onEnterEditAtLine(block.sourceLine, 'raw')
            }}
            title="Click to edit note in Raw source"
          >
            {(block.version || block.source || block.kind === 'discussion') && (
              <div className="fleet-outline-preview-note-meta">
                {block.version && <span className="fleet-outline-preview-version-badge">v:{block.version}</span>}
                {block.source && <span className="fleet-outline-preview-source-badge">{block.source}</span>}
                {!block.version && !block.source && <span className="fleet-outline-preview-version-badge">discussion</span>}
              </div>
            )}
            <div
              className="fleet-outline-preview-note-text"
              dangerouslySetInnerHTML={renderRich(block.text)}
            />
          </div>
        ))}
      </div>
    )
  }

  const renderSlide = (slide: DeckOutlineSlideNode, slideOrdinal?: number) => {
    const isActive = activeEntryLine === slide.sourceLine
    const shownNumber = slide.slideNumber ?? slideOrdinal ?? null
    return (
      <div
        key={`${slide.id}:${slide.sourceLine}`}
        data-preview-line={slide.sourceLine}
        className={`fleet-outline-preview-slide${isActive ? ' is-active' : ''}${slide.library ? ' is-library' : ''}`}
      >
        <div
          className="fleet-outline-preview-slide-head"
          onClick={() => {
            hideSlide()
            onEnterEditAtLine(slide.sourceLine, 2)
          }}
        >
          {renderLockButton(slide.sourceLine, slide.title, slide.locked)}
          <span
            className="fleet-outline-preview-slide-title"
            dangerouslySetInnerHTML={renderRich(slide.title)}
          />
          {renderPeekButton(slide, null)}
          {slide.empty && <span className="fleet-outline-preview-chip is-empty">empty</span>}
          {slide.library ? (
            <span className="fleet-outline-preview-chip is-library">.library</span>
          ) : (
            <button
              type="button"
              className="fleet-outline-preview-jump"
              title="Jump deck to this slide"
              onClick={e => {
                e.stopPropagation()
                hideSlide()
                onJumpToDeckLine(slide.sourceLine)
              }}
            >
              {shownNumber ? `Slide ${shownNumber} ↗` : '↗'}
            </button>
          )}
        </div>
        {showPictures && !slide.library && (
          <div className="fleet-outline-preview-picture">
            <SlidePicture
              project={projectName}
              file={sourceFile}
              slideId={slide.id}
              title={slide.title}
              onClick={() => {
                hideSlide()
                onJumpToDeckLine(slide.sourceLine)
              }}
            />
          </div>
        )}
        {depth >= 3 && slide.items.length > 0 && (
          <ul className="fleet-outline-preview-beats">
            {slide.items.map(item => renderItem(slide, item, 1))}
          </ul>
        )}
        {renderNotes(slide.notes)}
      </div>
    )
  }

  const renderSection = (sec: DeckOutlineSectionNode) => {
    const isActive = activeEntryLine === sec.sourceLine
    return (
      <section
        key={`${sec.id}:${sec.sourceLine}`}
        className={`fleet-outline-preview-section${sec.library ? ' is-library' : ''}`}
      >
        <div
          data-preview-line={sec.sourceLine}
          className={`fleet-outline-preview-section-head${isActive ? ' is-active' : ''}`}
          onClick={() => {
            hideSlide()
            onEnterEditAtLine(sec.sourceLine, 1)
          }}
        >
          {renderLockButton(sec.sourceLine, sec.title, sec.locked)}
          <span
            className="fleet-outline-preview-section-title"
            dangerouslySetInnerHTML={renderRich(sec.title)}
          />
          {!sec.library && (
            <button
              type="button"
              className="fleet-outline-preview-jump"
              title="Jump deck to this section"
              onClick={e => {
                e.stopPropagation()
                hideSlide()
                onJumpToDeckLine(sec.sourceLine)
              }}
            >
              {sec.slideNumber ? `Slide ${sec.slideNumber} ↗` : '↗'}
            </button>
          )}
        </div>
        {depth >= 3 && sec.epigraphItems.length > 0 && (
          <ul className="fleet-outline-preview-beats">
            {sec.epigraphItems.map(item =>
              renderItem(
                {
                  kind: 'slide',
                  id: sec.id,
                  explicitId: sec.explicitId,
                  title: sec.title,
                  rawTitle: sec.rawTitle,
                  sectionTitle: sec.title,
                  sectionId: sec.id,
                  sourceLine: sec.sourceLine,
                  endLine: sec.endLine,
                  rawSource: '',
                  slideIndex: sec.slideIndex,
                  slideNumber: sec.slideNumber,
                  frames: 1,
                  locked: sec.locked,
                  library: sec.library,
                  unplaced: sec.unplaced,
                  empty: false,
                  items: sec.epigraphItems,
                  notes: sec.notes,
                  backing: {
                    subBulletCount: 0,
                    deepBulletCount: 0,
                    figureCount: 0,
                    tableCount: 0,
                    setupChunkCount: 0,
                    hasNotes: sec.notes.length > 0,
                    notePreview: null,
                    byId: {},
                    entries: [],
                  },
                },
                item,
                1,
              ),
            )}
          </ul>
        )}
        {renderNotes(sec.notes)}
        {depth >= 2 && sec.slides.length > 0 && (
          <div className="fleet-outline-preview-section-slides">
            {sec.slides.map(slide => renderSlide(slide))}
          </div>
        )}
      </section>
    )
  }

  const libraryCount = outline.librarySlides.length

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className="fleet-outline-preview"
      onPointerDown={stopEventPropagation}
      onWheel={stopEventPropagation}
      onKeyDown={handleKeyDown}
    >
      {outline.title && (
        <div className="fleet-outline-preview-deck-title">
          <span dangerouslySetInnerHTML={renderRich(outline.title)} />
          <span className="fleet-outline-preview-meta">
            {outline.stats.slideCount} slides
            {libraryCount > 0 ? ` · ${libraryCount} library` : ''}
          </span>
        </div>
      )}

      {depth >= 2 && outline.orphanSlides.map(slide => renderSlide(slide))}
      {outline.sections.map(sec => renderSection(sec))}

      {(outline.library.length > 0 || libraryCount > 0) && (
        <div className="fleet-outline-preview-library-group">
          <button
            type="button"
            className="fleet-outline-preview-library-toggle"
            aria-expanded={libraryOpen}
            onClick={() => setLibraryOpen(open => !open)}
          >
            <span>{libraryOpen ? '▾' : '▸'}</span>
            <span>Library ({libraryCount} {libraryCount === 1 ? 'slide' : 'slides'})</span>
          </button>
          {libraryOpen && (
            <div className="fleet-outline-preview-library-body">
              {outline.library.map(entry =>
                entry.kind === 'section' ? renderSection(entry) : renderSlide(entry),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * ShadowHistoryOverlay — floating scrubber for navigating shadow repo history.
 *
 * Shows as a slim bar at the bottom of the canvas. The slider is a TIME AXIS
 * spanning from the oldest build to now. Dragging to a position queries the
 * server for the nearest real build at that timestamp. Step buttons move to
 * the actual adjacent build (one save at a time), so any historical version
 * is reachable even in projects with hundreds of thousands of builds.
 *
 * When changelog data is provided, a 2D space-time scatter panel appears
 * above the scrubber: X = time (shared axis with slider), Y = page position.
 * Each dot marks which document pages changed at each build.
 *
 * Pointer events are handled by BrowseIdle.markEventAsHandled, which prevents
 * TLDraw from calling setPointerCapture on the canvas and stealing the drag.
 */

import { useCallback, useRef, useState } from 'react'
import type { DiffPagePrompt } from '../historyPageProof'
import type { UnverifiedChange } from '../hooks/useWholeDocumentDiff'
import type { ShadowVersion, ShadowTimeBounds } from '../historyStore'
import { SpaceTimeDots, type ChangelogCommit } from './SpaceTimeDots'
import { timeShort } from '../../shared/time-short.mjs'
import './ShadowHistoryOverlay.css'

const SLIDER_STEPS = 1000  // resolution of the time-axis slider

function formatTime(ts: number): string {
  const now = Date.now()
  const diffMs = now - ts
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 7) return `${diffDay}d ago`
  return timeShort(ts)
}

// Map slider integer position (0=oldest, SLIDER_STEPS=current) to a timestamp
function sliderPosToTimestamp(pos: number, bounds: ShadowTimeBounds): number {
  if (pos >= SLIDER_STEPS) return Date.now()
  const t = pos / SLIDER_STEPS  // 0=oldest, 1≈newest
  return Math.round(bounds.oldest.timestamp + t * (bounds.newest.timestamp - bounds.oldest.timestamp))
}

// Map an active version's timestamp back to a slider position
function timestampToSliderPos(ts: number, bounds: ShadowTimeBounds): number {
  const span = bounds.newest.timestamp - bounds.oldest.timestamp
  if (span === 0) return 0
  const t = (ts - bounds.oldest.timestamp) / span
  return Math.round(Math.max(0, Math.min(SLIDER_STEPS - 1, t * SLIDER_STEPS)))
}

interface Props {
  timeBounds: ShadowTimeBounds
  /** Currently displayed version. null = current (no shadow column). */
  activeVersion: ShadowVersion | null
  loading: boolean
  /** Historical-layout failure for the active version; shown in the label. */
  layoutError?: string | null
  onScrubTime: (timestamp: number) => void
  onStep: (dir: 'older' | 'newer') => void
  /** Jump straight to the oldest build, instead of stepping to it. */
  onJumpOldest?: () => void
  /* What to do with the version you have scrubbed to. His, 2026-09-12: the
     compare affordances "can just be on the same control as the scrubber for
     versions", rather than behind a button in the table of contents that
     "replicates the version wheel that already exists". Undefined while there
     is no version selected, which is when neither action means anything. */
  onToggleWholeDocumentDiff?: () => void
  wholeDocumentDiffVisible?: boolean
  wholeDocumentDiffLoading?: boolean
  wholeDocumentDiffError?: string | null
  wholeDocumentDiffPending?: DiffPagePrompt | null
  wholeDocumentDiffUnverified?: readonly UnverifiedChange[]
  onToggleEditBridge?: () => void
  bridgeVisible?: boolean
  bridgeLoading?: boolean
  bridgeError?: string | null
  bridgeBuildCount?: number
  onClose: () => void
  onRealign?: () => void
  /** Changelog data for space-time dots overlay */
  changelog?: { commits: ChangelogCommit[]; totalPages: number }
  /* The project's accepted source revisions, newest first, or null while they
     have not arrived. The slider's own axis spans builds, which begin when the
     project was linked; a paper carried in after months of work has earlier
     revisions the slider cannot reach, and this is how they are chosen.
     Compared the same way a build is: the column renders that revision beside
     the current document. */
  sourceRevisions?: ShadowVersion[] | null
  sourceRevisionsError?: string | null
  onSelectSourceRevision?: (version: ShadowVersion) => void
}

export function ShadowHistoryOverlay({
  timeBounds, activeVersion, loading, layoutError, onScrubTime, onStep, onClose, onRealign, onJumpOldest, changelog,
  onToggleWholeDocumentDiff, wholeDocumentDiffVisible, wholeDocumentDiffLoading, wholeDocumentDiffError, wholeDocumentDiffPending, wholeDocumentDiffUnverified,
  onToggleEditBridge, bridgeVisible, bridgeLoading, bridgeError, bridgeBuildCount,
  sourceRevisions, sourceRevisionsError, onSelectSourceRevision,
}: Props) {
  const resolvedSliderVal = activeVersion
    ? timestampToSliderPos(activeVersion.timestamp, timeBounds)
    : SLIDER_STEPS  // rightmost = current

  // Optimistic local position: tracks the drag position immediately so the
  // slider doesn't snap back while waiting for the server to resolve a version.
  // Reset to null when activeVersion changes (server resolved).
  const [localPos, setLocalPos] = useState<number | null>(null)
  const sliderVal = localPos ?? resolvedSliderVal

  // When the server resolves a new version, clear the local optimistic position
  const prevHashRef = useRef<string | null>(null)
  const activeHash = activeVersion?.hash ?? null
  if (activeHash !== prevHashRef.current) {
    prevHashRef.current = activeHash
    if (localPos !== null) setLocalPos(null)
  }

  const lastScrubRef = useRef<number>(0)
  const handleRange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const pos = parseInt(e.target.value, 10)
    const now = Date.now()
    // Update local position immediately for smooth dragging
    setLocalPos(Math.min(pos, SLIDER_STEPS - 1))
    if (now - lastScrubRef.current < 50) return  // 50ms throttle for server calls
    lastScrubRef.current = now
    const clamped = Math.min(pos, SLIDER_STEPS - 1)
    onScrubTime(sliderPosToTimestamp(clamped, timeBounds))
  }, [onScrubTime, timeBounds])

  const isCurrent = activeVersion === null
  const isAtOldest = activeVersion?.hash === timeBounds.oldest.hash

  // All hooks above — hide via CSS instead of returning null (keeps hooks stable)
  const isHidden = isCurrent

  let labelText: React.ReactNode
  if (layoutError) {
    labelText = <span title={layoutError}>Shadow unavailable</span>
  } else if (loading) {
    labelText = <span className="shadow-scrubber-loading">Loading…</span>
  } else if (isCurrent) {
    labelText = <span className="shadow-current-badge">Current</span>
  } else if (activeVersion) {
    const time = formatTime(activeVersion.timestamp)
    const shortHash = activeVersion.hash.slice(0, 7)
    labelText = (
      <>
        <span className="shadow-time">{time}</span>
        <span style={{ opacity: 0.45, marginLeft: 4, fontFamily: 'monospace', fontSize: 10 }}>{shortHash}</span>
      </>
    )
  }

  const handleDotClick = useCallback((commit: ChangelogCommit) => {
    onScrubTime(commit.timestamp)
  }, [onScrubTime])

  // The selected revision is identified by hash, so the control keeps showing
  // which one is compared after the version label has moved on.
  const activeSourceRevision = sourceRevisions?.some(r => r.hash === activeVersion?.hash)
    ? activeVersion?.hash ?? ''
    : ''
  const handleSourceRevision = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const chosen = sourceRevisions?.find(r => r.hash === event.target.value)
    if (chosen && onSelectSourceRevision) onSelectSourceRevision(chosen)
  }, [sourceRevisions, onSelectSourceRevision])

  return (
    <div
      className={`shadow-scrubber-container${!isCurrent ? ' active' : ''}`}
      style={isHidden ? { display: 'none' } : undefined}
    >
      {/* Space-time dots panel — above the scrubber bar */}
      {changelog && (
        <SpaceTimeDots changelog={changelog} onSelect={handleDotClick} />
      )}

      {(wholeDocumentDiffError || layoutError) && (
        <div role="alert" className="shadow-history-error">{wholeDocumentDiffError || layoutError}</div>
      )}
      {wholeDocumentDiffPending && !wholeDocumentDiffError && (
        <div role="status" className="shadow-history-error">
          Scroll to page {wholeDocumentDiffPending.page} in the {wholeDocumentDiffPending.pane} column
          {wholeDocumentDiffPending.action === 'verify'
            ? ' to check the comparison. You can visit the two columns separately.'
            : ' to see the verified change.'}
        </div>
      )}
      {wholeDocumentDiffUnverified && wholeDocumentDiffUnverified.length > 0 && !wholeDocumentDiffError && (
        <details className="shadow-history-error">
          <summary>{wholeDocumentDiffUnverified.length} changed {wholeDocumentDiffUnverified.length === 1 ? 'passage is' : 'passages are'} unverified and not marked</summary>
          <ul>
            {wholeDocumentDiffUnverified.map(change => (
              <li key={`${change.pane}:${change.file}:${change.line}:${change.text}`}>
                {change.pane === 'current' ? 'Current' : 'Old'} {change.file}:{change.line}, page {change.pages.join('–')}: <code>{change.text}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {/* Scrubber bar */}
      <div className="shadow-scrubber-bar">
        {/* An overnight run is as many steps as the agent made builds, so the
            far end of the history needs one click rather than N. The slider
            reaches it too; a button says so. */}
        {onJumpOldest && (
          <button
            className="shadow-scrubber-step"
            disabled={isAtOldest}
            onClick={onJumpOldest}
            title="Oldest build — the start of the history"
          >⏮</button>
        )}

        <button
          className="shadow-scrubber-step"
          disabled={isAtOldest}
          onClick={() => onStep('older')}
          title="Older (one build)"
        >‹</button>

        <input
          type="range"
          className="shadow-scrubber-range"
          min={0}
          max={SLIDER_STEPS}
          value={sliderVal}
          onChange={handleRange}
          title="Drag to scrub history by time — right = current, left = older"
        />

        <button
          className="shadow-scrubber-step"
          disabled={isCurrent}
          onClick={() => onStep('newer')}
          title="Newer (one build)"
        >›</button>

        <span className="shadow-scrubber-label">{labelText}</span>

        {/* Skip, 2026-09-12: the compare affordances "can just be on the same
            control as the scrubber for versions". Choosing a source revision
            is one of them, so it sits here rather than in a panel of its own. */}
        {onSelectSourceRevision && (sourceRevisions?.length || sourceRevisionsError) && (
          <select
            className="shadow-scrubber-source-revision"
            value={activeSourceRevision}
            disabled={!sourceRevisions?.length}
            onChange={handleSourceRevision}
            title={sourceRevisionsError
              || 'Compare against a revision of the source, including revisions older than the first build'}
          >
            <option value="">
              {sourceRevisionsError ? 'Source revisions unavailable' : 'Source revision…'}
            </option>
            {(sourceRevisions ?? []).map(revision => (
              <option key={revision.hash} value={revision.hash}>
                {`${timeShort(revision.timestamp)} · ${revision.hash.slice(0, 7)}${revision.message ? ` · ${revision.message.slice(0, 60)}` : ''}`}
              </option>
            ))}
          </select>
        )}

        {onToggleWholeDocumentDiff && (
          <button
            className={`shadow-scrubber-action${wholeDocumentDiffVisible ? ' active' : ''}`}
            onClick={onToggleWholeDocumentDiff}
            disabled={wholeDocumentDiffLoading}
            title={wholeDocumentDiffError || 'Highlight every change between the current and historical document'}
          >
            {wholeDocumentDiffLoading ? 'Diffing…' : wholeDocumentDiffError ? 'Diff failed' : wholeDocumentDiffVisible ? 'Hide diff' : 'Show diff'}
          </button>
        )}

        {onToggleEditBridge && (
          <button
            className={`shadow-scrubber-action${bridgeVisible ? ' active' : ''}`}
            onClick={onToggleEditBridge}
            disabled={bridgeLoading}
            title={bridgeError || 'Expand the builds between these two versions into the gap'}
          >
            {bridgeLoading
              ? 'Expanding…'
              : bridgeError
                ? 'Bridge failed'
                : bridgeVisible
                  ? `Hide edit bridge${bridgeBuildCount ? ` (${bridgeBuildCount})` : ''}`
                  : 'Show edit bridge'}
          </button>
        )}

        {onRealign && !isCurrent && (
          <button
            className="shadow-scrubber-realign"
            onClick={onRealign}
            title="Re-align columns to viewport center"
          >⊙</button>
        )}

        <button className="shadow-scrubber-close" onClick={onClose} title="Close history">
          ×
        </button>
      </div>

    </div>
  )
}

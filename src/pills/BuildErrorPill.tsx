/**
 * BuildErrorPill — error sibling of BuildWarningPill.
 *
 * Single source of truth: reads the current build's errors straight from the
 * doc-version sentinel shape (errorsJson) in the Yjs store. NOT a fire-and-forget
 * signal — a build's error status is a stable property that must survive
 * reconnect/restart, so it lives in convergent Yjs state and the badge reads it
 * reactively. Errors with source locations retarget subscribed document viewers
 * without opening an editor or changing the layout; an error in a file with no
 * synctex table (a .qmd) opens a card of its rendered page at the line instead. Persists until the next
 * build writes a clean (error-free) sentinel.
 */
import { useState, useEffect, useRef, useContext, useCallback, useMemo, useSyncExternalStore } from 'react'
import { useEditor } from 'tldraw'
import type { TLShapeId } from 'tldraw'
import { ProjectContext } from '../PanelContext'
import { showBuildErrorInReferenceDocviews } from '../docviewReference'
import { buildErrorPlaceCard } from '../buildErrorPlace'
import { createDocCardBeside } from '../shapes/InlineDocShape'
import { fetchDocumentManifest } from '../loaders/documentFormatLoader'
import { documentBase, joinServedBase } from '../pageSource'
import { log } from '../logger'
import type { BuildError } from '../useYjsSync'
import { distinctErrors, splitErrorMessage } from './build-error-message.mjs'
import { useOutsidePointerDown, within } from '../outside-pointerdown'
import './BuildErrorPill.css'

async function buildErrorPlaceCardFor(projectName: string, err: BuildError) {
  const place = `${err.file}:${err.line}`
  let served = ''
  try {
    const base = documentBase(projectName)
    served = /^https?:\/\//.test(base) ? base : joinServedBase(import.meta.env.BASE_URL, base)
    const manifest = await fetchDocumentManifest(served)
    const card = buildErrorPlaceCard(err, manifest.pages || [], served)
    if (!card) log.warn('build-error', `click on ${place} opens nothing: no page in the manifest at ${served} has ${err.file} as its source`)
    return card
  } catch (error) {
    // A click has no caller to rethrow to; the warning is the report.
    log.warn('build-error', `click on ${place} opens nothing: reading the manifest at ${served || projectName} failed`, { error: String(error) })
    return null
  }
}

export function BuildErrorPill() {
  const editor = useEditor()
  const [showList, setShowList] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const doc = useContext(ProjectContext)

  // Read errors from the doc-version sentinel and re-read whenever it changes.
  // The snapshot is the sentinel's JSON string, so an unchanged store change
  // re-renders nothing.
  const subscribe = useCallback(
    (onChange: () => void) => (editor ? editor.store.listen(onChange, { scope: 'all' }) : () => {}),
    [editor],
  )
  const errorsJson = useSyncExternalStore(subscribe, () => {
    const s = editor?.store.get('shape:doc-version--sentinel' as TLShapeId) as { props?: { errorsJson?: string } } | undefined
    return s?.props?.errorsJson || ''
  })
  const errors = useMemo((): BuildError[] => {
    if (!errorsJson) return []
    try { const arr = JSON.parse(errorsJson); return Array.isArray(arr) ? arr : [] } catch { return [] }
  }, [errorsJson])
  const listVisible = showList && errors.length > 0

  useEffect(() => {
    if (!listVisible) return
    const previousFocus = document.activeElement as HTMLElement | null
    listRef.current?.focus({ preventScroll: true })
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setShowList(false)
    }
    document.addEventListener('keydown', handleKey, true)
    return () => {
      document.removeEventListener('keydown', handleKey, true)
      if (previousFocus?.isConnected) previousFocus.focus?.({ preventScroll: true })
    }
  }, [listVisible])

  // The ref is read when a press lands, not during render.
  useOutsidePointerDown(listVisible, target => within(containerRef)(target), () => setShowList(false))

  if (errors.length === 0) return null
  const shown = distinctErrors(errors)

  return (
    <div className="build-error-container" ref={containerRef}>
      <span
        className="build-error-badge"
        onClick={() => setShowList(s => !s)}
        onPointerDown={e => e.stopPropagation()}
        title={shown.length + ' build error' + (shown.length !== 1 ? 's' : '')}
      >&#9888;{shown.length}</span>
      {showList && (
        <>
        {/* Iframe events cannot reach the parent's outside-click listener.
            Keep the dismissal hit above the document and consume the whole
            click before closing, so it cannot also act on the canvas. */}
        <div
          className="build-error-backdrop"
          aria-hidden="true"
          onPointerDown={e => e.stopPropagation()}
          onPointerUp={e => e.stopPropagation()}
          onClick={e => { e.preventDefault(); e.stopPropagation(); setShowList(false) }}
          onWheel={e => e.stopPropagation()}
        />
        <div
          className="build-error-list"
          ref={listRef}
          tabIndex={-1}
          aria-label="Build errors"
          onPointerDown={e => e.stopPropagation()}
          onPointerUp={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          onWheel={e => e.stopPropagation()}
        >
          {shown.map((err: BuildError, i: number) => {
            const hasLine = err.line != null
            const { head, rest } = splitErrorMessage(err.message)
            return (
              <div
                key={i}
                className={'build-error-item' + (hasLine ? ' clickable' : '')}
                onClick={hasLine && doc ? (e) => {
                  const item = (e.currentTarget as HTMLElement).getBoundingClientRect()
                  const list = listRef.current?.getBoundingClientRect() ?? item
                  void showBuildErrorInReferenceDocviews(editor, doc.projectName, err).then(async shown => {
                    if (shown) return
                    // No synctex placement (a .qmd or .md source): open the
                    // rendered page at the line, as a place chip in chat does.
                    const card = await buildErrorPlaceCardFor(doc.projectName, err)
                    if (card) createDocCardBeside(editor, list, item, card)
                  })
                } : undefined}
              >
                {hasLine && <span className="build-error-loc">{(err.file || '').split('/').pop()}:{err.line}{err.lineEnd != null && err.lineEnd !== err.line ? `-${err.lineEnd}` : ''}</span>}
                <span className="build-error-head">{head}</span>
                {rest && <div className="build-error-rest">{rest}</div>}
              </div>
            )
          })}
        </div>
        </>
      )}
    </div>
  )
}

/**
 * BuildErrorPill — error sibling of BuildWarningPill.
 *
 * Single source of truth: reads the current build's errors straight from the
 * doc-version sentinel shape (errorsJson) in the Yjs store. NOT a fire-and-forget
 * signal — a build's error status is a stable property that must survive
 * reconnect/restart, so it lives in convergent Yjs state and the badge reads it
 * reactively. Errors with source locations retarget subscribed document viewers
 * without opening an editor or changing the layout. Persists until the next
 * build writes a clean (error-free) sentinel.
 */
import { useState, useEffect, useRef, useContext } from 'react'
import { useEditor } from 'tldraw'
import type { TLShapeId } from 'tldraw'
import { ProjectContext } from '../PanelContext'
import { showBuildErrorInReferenceDocviews } from '../docviewReference'
import type { BuildError } from '../useYjsSync'
import { distinctErrors, splitErrorMessage } from './build-error-message.mjs'
import './BuildErrorPill.css'

export function BuildErrorPill() {
  const editor = useEditor()
  const [errors, setErrors] = useState<BuildError[]>([])
  const [showList, setShowList] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const doc = useContext(ProjectContext)
  const listVisible = showList && errors.length > 0

  // Read errors from the doc-version sentinel and re-read whenever it changes.
  useEffect(() => {
    if (!editor) return
    const read = (): BuildError[] => {
      const s = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
      const json = (s as any)?.props?.errorsJson
      if (!json) return []
      try { const arr = JSON.parse(json); return Array.isArray(arr) ? arr : [] } catch { return [] }
    }
    setErrors(read())
    return editor.store.listen(() => setErrors(read()), { scope: 'all' })
  }, [editor])

  useEffect(() => {
    if (!listVisible) return
    const previousFocus = document.activeElement as HTMLElement | null
    listRef.current?.focus({ preventScroll: true })
    function handleClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowList(false)
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setShowList(false)
    }
    document.addEventListener('pointerdown', handleClick, true)
    document.addEventListener('keydown', handleKey, true)
    return () => {
      document.removeEventListener('pointerdown', handleClick, true)
      document.removeEventListener('keydown', handleKey, true)
      if (previousFocus?.isConnected) previousFocus.focus?.({ preventScroll: true })
    }
  }, [listVisible])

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
                onClick={hasLine && doc ? () => {
                  void showBuildErrorInReferenceDocviews(editor, doc.projectName, err)
                } : undefined}
              >
                {hasLine && <span className="build-error-loc">{(err.file || '').split('/').pop()}:{err.line}</span>}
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

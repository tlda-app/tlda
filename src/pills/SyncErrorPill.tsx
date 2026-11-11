/**
 * SyncErrorPill — quiet sibling of BuildErrorPill for mirror/source sync
 * failures. Asks the server whether this project's saves reached it
 * (`/sync/health`, computed from its checkouts when asked) on mount, on the
 * project's `sync-changed` event, and whenever the event stream reopens.
 *
 * It stays mounted in the build pills row and anchors itself bottom-right, with
 * the app's warnings: bottom-left is the document build-error surface, and sync
 * is the app reporting on itself rather than on the document.
 */
import { useState, useEffect, useRef, useContext } from 'react'
import { useEditor } from 'tldraw'
import { ProjectContext } from '../PanelContext'
import { useWorkshopEffects } from '../workshopEffects'
import { STORE_HTTP } from '../activeConfig'
import { listenToProjectEvents } from '../projectEvents'
import { isMyFleetShape } from '../shapes/fleet-utils'
import { dispatchFleetHudReset, dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { writeFleetHudExpanded } from '../wm/fleet-hud-state'
import './SyncErrorPill.css'

interface SyncError { message?: string; file?: string; kind?: 'source-conflict' | 'sync-error'; owner?: any; holder?: string | null }

/**
 * The sentence a person reads when a file is in conflict.
 *
 * Skip's rule, and it is the one that decides the wording: "what the options
 * are should dictate what we describe as the situation." A pill is an
 * interface, not a status readout — a description a person cannot act on is
 * just a fact about their day.
 *
 * There is exactly one option here. Clicking opens the file in the source
 * editor with both versions marked up, and the person picks. That is true
 * whoever holds the other copy — a machine, the live editor, a linked remote
 * — because resolving it in the paper is what clears it for everybody, and the
 * owner's own machine takes the resolution afterwards.
 *
 * So the headline states the choice and the invitation, and never the cause.
 * Whose copy it is belongs underneath, where it tells you whether you are
 * fixing your own or taking someone else's — which changes nothing about what
 * you do next, and would be noise in the sentence that asks you to do it.
 *
 * If we ever offer keep-mine and keep-theirs as buttons, this sentence has to
 * change: two options that pick between sides need the sides named.
 */
function conflictSentence(conflict: { file?: string }): string {
  return `${conflict.file || 'A file'} has two versions — open it to pick`
}

/** Whose copy is holding the other version, in the words a person would use. */
function conflictHolder(conflict: { source?: string; owner?: any }): string | null {
  if (conflict.source === 'source-room') return 'the live editor is holding the other one'
  if (conflict.source === 'overleaf') return 'Overleaf is holding the other one'
  const owner = conflict.owner || {}
  const machine = owner.participant || owner.machineId || owner.daemonKey
  return machine && machine !== 'unknown' ? `${machine} is holding the other one` : null
}

export function SyncErrorPill() {
  const workshopEffects = useWorkshopEffects()
  const editor = useEditor()
  const [syncErrors, setSyncErrors] = useState<SyncError[]>([])
  const [projectErrors, setProjectErrors] = useState<SyncError[]>([])
  const [showList, setShowList] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const doc = useContext(ProjectContext)
  const errors = [...projectErrors, ...syncErrors]

  useEffect(() => {
    const name = doc?.projectName
    // Operator diagnostics: a student's view asks nothing about sync.
    if (!workshopEffects || !name) return
    let cancelled = false
    const read = async () => {
      try {
        const res = await fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(name)}/sync/health`)
        const health = res.ok ? await res.json() : null
        if (cancelled) return
        // Unknown (a daemon that could not be asked) is not an error to show.
        setSyncErrors(health && health.ok === false ? [{ kind: 'sync-error', message: health.error }] : [])
      } catch {
        if (!cancelled) setSyncErrors([])
      }
    }
    void read()
    const stop = listenToProjectEvents({
      onOpen: () => { void read() },
      onEvent: event => { if (event.type === 'sync-changed' && event.name === name) void read() },
    })
    return () => { cancelled = true; stop() }
  }, [doc?.projectName, workshopEffects])

  useEffect(() => {
    if (!workshopEffects || !doc?.projectName) return
    let cancelled = false
    const read = async () => {
      try {
        const res = await fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(doc.projectName)}`)
        if (!res.ok) throw new Error(`project ${res.status}`)
        const info = await res.json()
        if (cancelled) return
        const conflicts = Array.isArray(info?.sourceSyncConflicts) ? info.sourceSyncConflicts : []
        if (conflicts.length === 0) {
          setProjectErrors([])
          return
        }
        const conflictErrors = conflicts.map((conflict: any) => ({
          kind: 'source-conflict' as const,
          file: conflict.file,
          owner: conflict.owner,
          message: conflictSentence(conflict),
          holder: conflictHolder(conflict),
        }))
        setProjectErrors(conflictErrors)
      } catch {
        if (!cancelled) setProjectErrors([])
      }
    }
    void read()
    const interval = window.setInterval(read, 5000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [doc?.projectName, workshopEffects])

  const openConflictInSourceEditor = (file?: string) => {
    if (!file) return
    const sourceEditor = editor.getCurrentPageShapes()
      .find((shape: any) => shape.type === 'fleet-source-editor' && isMyFleetShape(shape)) as any
    if (!sourceEditor) {
      setShowList(false)
      return
    }
    editor.updateShape({
      id: sourceEditor.id,
      type: sourceEditor.type,
      props: { file, title: file, line: 1 },
    } as any)
    writeFleetHudExpanded(true)
    dispatchFleetHudToggle({ expanded: true })
    dispatchFleetHudReset()
    setShowList(false)
  }

  useEffect(() => {
    if (!showList) return
    function handleClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setShowList(false)
      }
    }
    document.addEventListener('pointerdown', handleClick, true)
    return () => document.removeEventListener('pointerdown', handleClick, true)
  }, [showList])

  if (errors.length === 0) return null

  return (
    <div className="sync-error-container" ref={containerRef}>
      <span
        className={'sync-error-badge' + (errors.some(e => e.kind === 'source-conflict') ? ' sync-error-badge-conflict' : '')}
        onClick={() => setShowList(s => !s)}
        onPointerDown={e => e.stopPropagation()}
        title={errors.some(e => e.kind === 'source-conflict') ? 'Source sync blocked' : 'Mirror sync failed'}
      >⇄ sync</span>
      {showList && (
        <div className="sync-error-list" onPointerDown={e => e.stopPropagation()}>
          <div className="sync-error-head">
            {errors.some(e => e.kind === 'source-conflict') ? 'Source sync blocked' : 'Mirror sync failed'}
          </div>
          {errors.map((err, i) => (
            <div
              key={i}
              className={'sync-error-item' + (err.kind === 'source-conflict' ? ' clickable' : '')}
              onClick={err.kind === 'source-conflict' ? () => openConflictInSourceEditor(err.file) : undefined}
            >
              {String(err?.message ?? err)}
              {err.holder ? <div className="sync-error-holder">{err.holder}</div> : null}
            </div>
          ))}
          <div className="sync-error-note">
            {errors.some(e => e.kind === 'source-conflict')
              ? 'Resolve the conflict markers, then push the resolved source through tlda.'
              : 'Your working copy may be out of step with the build. This clears automatically on the next clean sync.'}
          </div>
        </div>
      )}
    </div>
  )
}

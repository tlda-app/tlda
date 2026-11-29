import { useState, useEffect, useRef, useCallback, type ReactNode } from 'react'
import { useEditor, type TLShapeId } from 'tldraw'
import type { SvgDocument } from '../svgDocumentLoader'
import { DocumentCanvasControls } from '../DocumentCanvasControls'
import { AgentAttentionOverlay } from '../overlays/AgentAttentionOverlay'
import { FleetToolGhost } from '../overlays/FleetToolGhost'
import { FleetNudgeGuides } from '../overlays/FleetNudgeGuides'
import { FleetHUD } from '../overlays/FleetHUD'
import { FleetMaximizedPanel } from '../overlays/FleetMaximizedPanel'
import { FleetIconPill } from '../pills/FleetIconPill'
import { describeBuildCurrency, shortRevision, wheelSaveEntryText, wheelBuiltRows, wheelHoldsSaveEntry, wheelRowTimes } from '../pills/build-currency.mjs'
import { useProjectRecord } from '../pills/project-record'
import { timeShort } from '../../shared/time-short.mjs'
import type { DocumentControlState } from '../documentControls'
import { registerSourceEditorLauncher } from '../sourceEditorJump'
import { setPendingSourceEditorPlacement } from '../tools/FleetSourceEditorTool'
import { isFleetHudHidden, writeFleetHudExpanded } from '../wm/fleet-hud-state'
import { dispatchFleetHudToggle } from '../wm/editor-host-bridge'

/**
 * VersionStamp — shows a small stack of recent build timestamps with
 * perspective-style opacity. The current (latest) version is most visible;
 * older versions fade out.
 * Updates after each build.
 */
const MAX_VISIBLE_VERSIONS = 5

function VersionStamp({ document }: { document: SvgDocument }) {
  const projectName = document.name
  const editor = useEditor()
  const [sentinel, setSentinel] = useState<{ commitHash: string; buildReadyAt: number; sourceRevision: string | null; acceptSeq: number | null } | null>(null)
  const [history, setHistory] = useState<Array<{ hash: string; timestamp: number }>>([])
  const [activeIdx, setActiveIdx] = useState(0)
  const [hovering, setHovering] = useState(false)
  // Saved side: the project record, re-read so a save with no following
  // build shows up here within seconds rather than at the next reload.
  const record = useProjectRecord(projectName)
  const saved = record && {
    sourceRevision: record.sourceRevision ?? null,
    acceptSeq: typeof record.acceptSeq === 'number' ? record.acceptSeq : null,
    buildStatus: record.buildStatus ?? null,
    buildQueued: record.buildQueued === true,
    lastBuild: record.lastBuild ?? null,
    acceptedAt: typeof record.acceptedAt === 'string' ? record.acceptedAt : null,
  }
  const prevHashRef = useRef<string | null>(null)

  // Watch the Yjs sentinel — updates exactly when the shadow git commit completes.
  // Yjs is convergent: reconnecting always delivers the latest state.
  useEffect(() => {
    if (!editor) return
    const read = () => {
      const s = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
      const p = (s as any)?.props
      if (!p?.commitHash || p.commitHash === 'unknown') return null
      return {
        commitHash: p.commitHash as string,
        buildReadyAt: (p.buildReadyAt || p.timestamp || 0) as number,
        sourceRevision: typeof p.sourceRevision === 'string' ? p.sourceRevision : null,
        acceptSeq: typeof p.acceptSeq === 'number' ? p.acceptSeq : null,
      }
    }
    const v = read()
    if (v) {
      setSentinel(v)
    }
    return editor.store.listen(() => {
      const v = read()
      if (v) setSentinel(v)
    }, { source: 'remote', scope: 'all' })
  }, [editor])

  // When the commit hash changes, fetch version history for display.
  useEffect(() => {
    if (!sentinel?.commitHash || sentinel.commitHash === prevHashRef.current) return
    prevHashRef.current = sentinel.commitHash

    fetch(`/api/projects/${projectName}/history/shadow`)
      .then(r => r.ok ? r.json() : null)
      .then(raw => {
        const data: Array<{ hash: string; timestamp: number }> = raw?.versions || raw
        if (data?.length > 0) { setHistory(data.slice(0, MAX_VISIBLE_VERSIONS)); setActiveIdx(0) }
      }).catch(e => console.warn('[viewer] shadow history fetch failed:', e.message))
  }, [sentinel?.commitHash, projectName])

  // One row per save whose build finished, named by when that save was
  // accepted, when the server says which saves those are; otherwise the
  // recorded versions, as before.
  const builtRows = wheelBuiltRows(record?.builtSaves)
  const display: Array<{ key: string; hash: string; timestamp: number }> = builtRows
    ?? (history.length > 0
      ? history.map((v, i) => ({ key: v.hash, hash: v.hash, timestamp: i === 0 && sentinel ? sentinel.buildReadyAt || v.timestamp : v.timestamp }))
      : sentinel ? [{ key: sentinel.commitHash, hash: sentinel.commitHash, timestamp: sentinel.buildReadyAt }] : [])

  const handleClick = useCallback((idx: number) => {
    if (idx === 0) return
    const v = display[idx]
    if (!v) return
    ;(window as any).__shadowScrubVersion?.({ hash: v.hash, timestamp: v.timestamp })
    setActiveIdx(idx)
  }, [display])

  const verdict = describeBuildCurrency({
    renderedRevision: sentinel?.sourceRevision ?? null,
    renderedSeq: sentinel?.acceptSeq ?? null,
    savedRevision: saved?.sourceRevision ?? null,
    savedSeq: saved?.acceptSeq ?? null,
    status: saved?.buildStatus ?? null,
    queued: saved?.buildQueued === true,
    lastBuild: saved?.lastBuild ?? null,
  })
  // The wheel gains one entry, red-little in the same styling, when the
  // latest save is not what the wheel shows: the save has no build (or its
  // build failed). Normal building transients stay grey — no red flash on
  // every edit.
  const savedHash = shortRevision(saved?.sourceRevision) ?? (Number.isInteger(saved?.acceptSeq) ? `·${saved?.acceptSeq}` : null)
  // A finished build whose row has not arrived yet keeps its entry, named as
  // still building, until the re-read record lists it.
  const holding = wheelHoldsSaveEntry({ state: verdict.state, savedRevision: saved?.sourceRevision, builtRows })
  const showUnbuilt = (verdict.loud || verdict.state === 'stale-building' || verdict.state === 'stale-queued' || holding) && savedHash
  // Every listed row's time, top first; rows that share a minute show seconds.
  // Without a build the wheel lists only the top row.
  const savedAt = showUnbuilt && saved?.acceptedAt ? Date.parse(saved.acceptedAt) : NaN
  const listed = (Number.isFinite(savedAt) ? [savedAt] : []).concat(sentinel ? display.map(v => v.timestamp) : [])
  const rowTimes = wheelRowTimes(listed, (ts, options) => timeShort(ts, undefined, options))
  const displayTimes = Number.isFinite(savedAt) ? rowTimes.slice(1) : rowTimes
  const unbuiltEntry = showUnbuilt
    ? {
        text: wheelSaveEntryText({ state: holding ? 'stale-building' : verdict.state, savedHash, savedTime: Number.isFinite(savedAt) ? rowTimes[0] : null }),
        title: verdict.label,
        red: verdict.loud,
      }
    : null

  if (!sentinel) {
    // No build yet: if a save exists the wheel is just the red entry.
    if (unbuiltEntry) {
      return (
        <div className="version-stamp" onPointerDown={e => e.stopPropagation()}>
          <div
            className={`version-stamp-entry${unbuiltEntry.red ? ' unbuilt' : ''}`}
            style={{ opacity: 0.85 }}
            title={unbuiltEntry.title}
          >
            {unbuiltEntry.text}
          </div>
        </div>
      )
    }
    return null
  }

  return (
    <div
      className="version-stamp"
      onPointerDown={e => e.stopPropagation()}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {unbuiltEntry && (
        <div
          className={`version-stamp-entry${unbuiltEntry.red ? ' unbuilt' : ''}`}
          style={{ opacity: 0.85 }}
          title={unbuiltEntry.title}
        >
          {unbuiltEntry.text}
        </div>
      )}
      {display.map((v, i) => {
        const ts = v.timestamp
        const hash7 = v.hash.slice(0, 7)
        const time = displayTimes[i]
        const isActive = i === activeIdx
        const baseOpacity = isActive ? 0.7 : Math.max(0.08, 0.35 - i * 0.07)
        return (
          <div
            key={v.key}
            className={`version-stamp-entry${isActive ? ' active' : ''}`}
            style={{ opacity: baseOpacity }}
            onClick={() => handleClick(i)}
            title={`${hash7} — ${new Date(ts).toLocaleString()}`}
          >
            {time}{hovering && i === 0 && <span className="version-stamp-hash"> · {hash7}</span>}
          </div>
        )
      })}
    </div>
  )
}

function AgentAttentionCanvas() {
  const editor = useEditor()
  return <AgentAttentionOverlay editor={editor} />
}

function SourceEditorLauncher({ projectName }: { projectName: string }) {
  const editor = useEditor()
  useEffect(() => {
    if (!projectName) return
    return registerSourceEditorLauncher(projectName, target => {
      if (isFleetHudHidden()) {
        writeFleetHudExpanded(true)
        dispatchFleetHudToggle({ expanded: true })
      }
      setPendingSourceEditorPlacement(target)
      editor.setCurrentTool('fleet-source-editor')
    })
  }, [editor, projectName])
  return null
}

export function WorkspaceDocumentControls({ document, panel }: { document: SvgDocument; panel: ReactNode }) {
  return <DocumentCanvasControls document={document} panel={panel}
    attention={<AgentAttentionCanvas />}
    version={<VersionStamp document={document} />}
    fleetGuides={<><SourceEditorLauncher projectName={document.name} /><FleetToolGhost /><FleetNudgeGuides /></>}
  />
}

export function WorkspaceDocumentPills({ editor }: DocumentControlState) {
  return editor && <FleetIconPill mainEditor={editor} />
}

export function WorkspaceDocumentOverlays({ editor }: DocumentControlState) {
  return editor && <><FleetHUD mainEditor={editor} /><FleetMaximizedPanel editor={editor} /></>
}

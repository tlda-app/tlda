import { useWorkshopEffects } from '../workshopEffects'
import { STORE_HTTP } from '../activeConfig'
import { useState, useEffect, useRef, useMemo } from 'react'
import { useEditor } from 'tldraw'
import type { TLShapeId } from 'tldraw'
import { showBuildErrorInReferenceDocviews } from '../docviewReference'
import type { BuildError } from '../useYjsSync'
import { splitErrorMessage } from './build-error-message.mjs'
import { agoLabel, buildListModel, projectFailureLabel } from './build-list-model.mjs'
import { useOutsidePointerDown, within } from '../outside-pointerdown'
import type { ListedProject } from './build-list-model.mjs'
import { onBuildProgressSignal, onBuildQueueSignal } from '../useYjsSync'
import { getSignalReplayMs } from '../../shared/signals.ts'
import type { SvgDocument } from '../svgDocumentLoader'
import { buildProgressLabel, buildingSaveLabel } from './build-progress-label.mjs'
import { fetchDocConfig, type DocConfig } from '../pageSource'
import { timeShort } from '../../shared/time-short.mjs'
import { sourceActivityFromEvents } from './source-activity-from-events'
import {
  initialQueueState,
  reduceQueueSignal,
  applyQueueSeed,
  queueSummaryLabel,
  queueLastCompact,
  queueDetailSections,
} from './build-queue-label.mjs'
import { useFleetEvents } from '../fleet-data-adapter'
import { getAgents } from '../fleet/fleet-data.mjs'
import { latestProjectBuildCard, projectBuildLogUrl } from './build-panel-diagnostics.mjs'
import './BuildProgressPill.css'

function timeLabel(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(timestamp)
}


const TERMINAL_FADE_MS = 4000

export function BuildProgressPill({ document }: { document: SvgDocument }) {
  const workshopEffects = useWorkshopEffects()
  const editor = useEditor()
  const [phase, setPhase] = useState<string | null>(null)
  const [detail, setDetail] = useState<string | null>(null)
  const [visible, setVisible] = useState(false)
  const fadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [sourceFile, setSourceFile] = useState<string | null>(null)
  const [queue, setQueue] = useState(initialQueueState)
  const [recentTerminal, setRecentTerminal] = useState(false)
  const terminalTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [rawLine, setRawLine] = useState<string | null>(null)
  const [showQueue, setShowQueue] = useState(false)
  const queuePanelRef = useRef<HTMLDivElement>(null)
  const pillTextRef = useRef<HTMLSpanElement>(null)
  const [projects, setProjects] = useState<ListedProject[]>([])
  const [errors, setErrors] = useState<BuildError[]>([])
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [saved, setSaved] = useState<DocConfig | null>(null)

  // Which save is building, and the latest save, by when each was accepted:
  // the same project record the version wheel reads, re-read as the build
  // reports progress.
  useEffect(() => {
    let cancelled = false
    const read = () => {
      fetchDocConfig(document.name)
        .then(config => { if (!cancelled && config) setSaved(config) })
        .catch(() => {})
    }
    read()
    const off = onBuildProgressSignal(read)
    return () => { cancelled = true; off() }
  }, [document.name])

  // This project's current errors, from the doc-version sentinel BuildErrorPill
  // reads; each names the document root it belongs to.
  useEffect(() => {
    const read = (): BuildError[] => {
      const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
      const json = (sentinel?.props as { errorsJson?: string } | undefined)?.errorsJson
      if (!json) return []
      try { const parsed = JSON.parse(json); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
    }
    setErrors(read())
    return editor.store.listen(() => setErrors(read()), { scope: 'all' })
  }, [editor])

  // Every project's last build, read on mount (the pill names this project's
  // failed documents) and again each time the list opens.
  useEffect(() => {
    let live = true
    fetch(`${STORE_HTTP}/api/projects`)
      .then(response => (response.ok ? response.json() : null))
      .then(body => { if (live && Array.isArray(body?.projects)) setProjects(body.projects) })
      .catch(() => {})
    return () => { live = false }
  }, [showQueue])

  useEffect(() => {
    const read = () => {
      const pageId = editor.getCurrentPageId()
      const candidates = [...document.pages, ...(document.partPages || [])]
        .filter(page => page.tldrawPageId === pageId && /\.(?:md|markdown)$/i.test(page.source?.file || ''))
      setSourceFile(candidates[0]?.source?.file || null)
    }
    read()
    return editor.store.listen(read, { scope: 'session', source: 'all' })
  }, [document, editor])

  // The source file of the page being viewed. Reactive to camera and page
  // changes through useValue: the camera is not store state, so a store
  // Who is editing this file, and who last changed it -- read off the events the
  // client already receives. Skip: "you can just push to the pill like we push
  // to chat", "it's just a different filter on events".
  //
  // This replaced a /:name/source-activity route polled every 1000ms per open
  // file, and then a bespoke signal:source-activity broadcast that was a second
  // push mechanism beside the one already here. Both are deleted.
  const events = useFleetEvents()
  const buildCard = useMemo(() => latestProjectBuildCard(events, document.name), [events, document.name])
  const sourceActivity = useMemo(() => {
    if (!sourceFile) return null
    const agents = getAgents() || []
    const nameOf = (id: string) =>
      agents.find((a: any) => a?.id === id)?.friendly_name || id
    return sourceActivityFromEvents(events, document.name, sourceFile, nameOf)
  }, [events, document.name, sourceFile])

  useEffect(() => {
    return onBuildProgressSignal((signal) => {
      let label = ''
      let detail = signal.detail
      switch (signal.phase) {
        case 'compiling':  label = 'compiling';  break
        case 'converting': break
        case 'hot':        break
        case 'done':       label = 'done'; break
        case 'failed':     label = 'failed';     break
      }
      if (signal.phase === 'compiling' && signal.detail) setRawLine(signal.detail)
      if (!label) return
      setPhase(label)
      setDetail(detail)
      setVisible(true)

      if (fadeTimer.current) clearTimeout(fadeTimer.current)

      if (signal.phase === 'done' || signal.phase === 'failed') {
        fadeTimer.current = setTimeout(() => {
          setVisible(false)
          fadeTimer.current = null
        }, 4000)
      }
    })
  }, [])

  useEffect(() => {
    if (!workshopEffects) return
    // Mount seed: the replay arrives ~500ms after join and loses the race
    // whenever the pill mounts later, so a reloaded viewer would sit empty
    // mid-drain. The cached last value closes the race; the timestamp guard
    // makes a stale seed a no-op against live state already reduced.
    // `optional=1`: a document that has never built has no cached signal, which
    // is an ordinary answer (204) and not a missing resource (404) — the latter
    // is a console error on every load of a document nobody has built lately.
    fetch(`${STORE_HTTP}/api/projects/${document.name}/signal/${encodeURIComponent('signal:build-queue')}?optional=1`)
      .then(response => (response.status === 200 ? response.json() : null))
      .then(cached => {
        if (cached) setQueue(previous => applyQueueSeed(previous, cached, getSignalReplayMs('signal:build-queue') ?? 0))
      })
      .catch(() => {})
    return onBuildQueueSignal((signal) => {
      setQueue(previous => reduceQueueSignal(previous, signal))
      if (signal.stage === 'terminal') {
        // The structured result replaces the stuck raw line: queue builds
        // never send a legacy done/failed, so without this the pill would
        // fall back to the last churned line after the summary fades.
        setVisible(false)
        if (fadeTimer.current) {
          clearTimeout(fadeTimer.current)
          fadeTimer.current = null
        }
        setRecentTerminal(true)
        if (terminalTimer.current) clearTimeout(terminalTimer.current)
        terminalTimer.current = setTimeout(() => {
          setRecentTerminal(false)
          terminalTimer.current = null
        }, TERMINAL_FADE_MS)
      } else if (signal.stage === 'started') {
        setRecentTerminal(false)
        if (terminalTimer.current) {
          clearTimeout(terminalTimer.current)
          terminalTimer.current = null
        }
      }
    })
  }, [workshopEffects, document.name])

  // The pill text toggles the list itself, so a press on it is not outside.
  useOutsidePointerDown(showQueue, within(queuePanelRef, pillTextRef), () => setShowQueue(false))

  let activityLabel = ''
  if (sourceActivity?.editors?.length) {
    const names = sourceActivity.editors.map(editor => editor.name)
    activityLabel = names.length === 1 ? `${names[0]} is editing` : `${names.join(', ')} are editing`
  } else if (sourceActivity?.lastChangedAt && sourceActivity.lastChangedBy) {
    activityLabel = `Not being edited · last changed ${timeLabel(sourceActivity.lastChangedAt)} by ${sourceActivity.lastChangedBy}`
  }

  const hasQueue = queue.current != null || queue.last != null
  const list = buildListModel({ projectName: document.name, projects, errors, building: queue.current != null })
  // What the result is for: the documents that failed, else the project.
  const failedDocuments = list.thisProject.documents.filter(row => row.state === 'failed').map(row => row.label)
  const subject = failedDocuments.length ? failedDocuments.join(', ') : list.thisProject.label
  const queueSummary = hasQueue
    ? queueSummaryLabel({ current: queue.current, last: queue.last, recentTerminal, subject })
    : null
  const building = buildingSaveLabel({
    running: saved?.runningBuild ?? null,
    savedRevision: saved?.sourceRevision ?? null,
    savedAt: saved?.acceptedAt ?? null,
    queued: saved?.buildQueued === true,
    formatTime: timeShort,
  })
  const legacy = buildProgressLabel({ visible, phase, detail, activityLabel, building })
  const lastCompact = hasQueue ? queueLastCompact({ last: queue.last, subject }) : null
  // Active queue state wins over everything; a fresh terminal wins over
  // presence; live legacy state (churn, editing) wins over a stale result;
  // the stale result still shows rather than nothing, keeping the Last
  // section and its panel one glance away.
  const label = queueSummary || legacy || lastCompact || buildCard?.label || projectFailureLabel(list)
  if (!label) return null

  const sections = queueDetailSections({ current: queue.current, last: queue.last })
  const group = (key: string, title: string, count: number) => (
    <button className="fleet-agents-group" aria-expanded={!folded[key]}
      onClick={() => setFolded(state => ({ ...state, [key]: !state[key] }))}>
      {folded[key] ? '▸' : '▾'} {title} ({count})
    </button>
  )

  return (
    <>
      <span
        ref={pillTextRef}
        className="build-progress-text clickable"
        onPointerDown={e => e.stopPropagation()}
        onClick={() => setShowQueue(shown => !shown)}
        title="Build queue — click for status, diagnostics and log"
        style={label.includes('\n') ? { whiteSpace: 'pre' } : undefined}
      >
        {label}
      </span>
      {showQueue && (
        <div
          className="build-queue-panel build-list-panel"
          ref={queuePanelRef}
          onPointerDown={e => e.stopPropagation()}
        >
          {group('this', 'This Project', list.thisProject.documents.length)}
          {!folded.this && list.thisProject.documents.map(row => {
            const located = row.errors.find(error => error.line != null)
            return (
              <div key={row.key} className={`build-list-row ${row.state}`}>
                <div
                  className={'build-list-row-main' + (located ? ' clickable' : '')}
                  title={row.path}
                  onClick={located ? () => { void showBuildErrorInReferenceDocviews(editor, document.name, located) } : undefined}
                >
                  <span className="build-list-col-name">{row.label}</span>
                  <span className="build-list-col-state">{row.state}</span>
                  <span className="build-list-col-detail">{row.errors.length ? splitErrorMessage(row.errors[0].message).head : ''}</span>
                  <span className="build-list-col-seen">{agoLabel(row.at)}</span>
                </div>
                {row.errors.map((err, i) => {
                  const hasLine = err.line != null
                  const { head, rest } = splitErrorMessage(err.message)
                  const loc = hasLine ? `${(err.file || row.path || '').split('/').pop()}:${err.line} ` : ''
                  return (
                    <div
                      key={i}
                      className={'build-list-row-error' + (hasLine ? ' clickable' : '')}
                      onClick={hasLine ? () => { void showBuildErrorInReferenceDocviews(editor, document.name, err) } : undefined}
                    >
                      <div className="build-list-row-error-head">{loc}{head}</div>
                      {rest ? <div className="build-list-row-error-rest">{rest}</div> : null}
                    </div>
                  )
                })}
              </div>
            )
          })}
          {!folded.this && sections && hasQueue && <>
          <div className="build-queue-section">Now</div>
          {sections.now.lines.map((line, i) => (
            <div key={`now-${i}`} className="build-queue-item">{line}</div>
          ))}
          <div className="build-queue-section">Next / background</div>
          {sections.next.lines.map((line, i) => (
            <div key={`next-${i}`} className="build-queue-item">{line}</div>
          ))}
          <div className="build-queue-section">Last result</div>
          {sections.last.lines.map((line, i) => (
            <div key={`last-${i}`} className="build-queue-item">{line}</div>
          ))}
          </>}
          {!folded.this && rawLine && (
            <>
              <div className="build-queue-section">Latest compiler output</div>
              <div className="build-queue-item diagnostic">{rawLine}</div>
            </>
          )}
          {!folded.this && buildCard && (
            <>
              <div className="build-queue-section">Latest recorded build card · {new Date(buildCard.timestamp).toLocaleString()}</div>
              <div className="build-queue-item">{buildCard.markdown}</div>
            </>
          )}
          {!folded.this && <div className="build-queue-item">
            <a href={projectBuildLogUrl(document.name)} target="_blank" rel="noopener noreferrer">Current project build log and status (JSON)</a>
          </div>}
          {group('others', 'Other projects', list.others.length)}
          {!folded.others && list.others.map(row => (
            <div key={row.key} className={`build-list-row ${row.state}`}>
              <div className="build-list-row-main" title={row.documents.join(', ')}>
                <span className="build-list-col-name">{row.label}</span>
                <span className="build-list-col-state">{row.state}</span>
                <span className="build-list-col-detail">{row.documents.join(', ')}</span>
                <span className="build-list-col-seen">{agoLabel(row.at)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

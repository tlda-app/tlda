import { useState, useEffect, useRef, useMemo } from 'react'
import { useEditor, useValue } from 'tldraw'
import { onBuildProgressSignal, onBuildQueueSignal } from '../useYjsSync'
import { getSignalReplayMs } from '../../shared/signals.ts'
import type { SvgDocument } from '../svgDocumentLoader'
import { buildProgressLabel } from './build-progress-label.mjs'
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
import './BuildProgressPill.css'

function timeLabel(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(timestamp)
}

// Pages of the document that are actually on the editor's current page,
// with the runtime bounds of their shape records. A page whose shape was
// never materialized keeps its loader box for position, matched by the
// loader page id.
function readViewedSource(
  editor: ReturnType<typeof useEditor>,
  document: SvgDocument,
): string | null {
  const pageId = editor.getCurrentPageId()
  const viewport = editor.getViewportPageBounds()
  const cx = (viewport.minX + viewport.maxX) / 2
  const cy = (viewport.minY + viewport.maxY) / 2
  type Placed = { file: string; minX: number; minY: number; maxX: number; maxY: number }
  const placed: Placed[] = []
  for (const page of [...document.pages, ...(document.partPages || [])]) {
    const file = page.source?.file
    if (!file || !/\.(?:qmd|md|markdown)$/i.test(file)) continue
    const rec = (page.shapeId ? editor.store.get(page.shapeId) : undefined) as
      | { parentId?: unknown; x?: unknown; y?: unknown; props?: { w?: unknown; h?: unknown } }
      | undefined
    if (rec) {
      if (rec.parentId !== pageId) continue
      if (typeof rec.x === 'number' && typeof rec.y === 'number'
        && typeof rec.props?.w === 'number' && typeof rec.props?.h === 'number') {
        placed.push({ file, minX: rec.x, minY: rec.y, maxX: rec.x + rec.props.w, maxY: rec.y + rec.props.h })
      }
    } else if (page.tldrawPageId === pageId) {
      placed.push({ file, minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity })
    }
  }
  if (placed.length === 1) return placed[0].file
  const hit = placed.find(p => cx >= p.minX && cx <= p.maxX && cy >= p.minY && cy <= p.maxY)
  return hit?.file ?? null
}

const TERMINAL_FADE_MS = 4000

export function BuildProgressPill({ document }: { document: SvgDocument }) {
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
  // listener alone goes stale on every pan and zoom. Resolution reads the
  // shape records, not the loader ids — the loader's tldrawPageId is a
  // pre-map id that does not survive the default-page reuse, while the
  // record knows where its page actually landed and how large it is now.
  const viewedSource = useValue(
    `build-viewed-source-${document.name}`,
    () => readViewedSource(editor, document),
    [editor, document],
  )

  // Who is editing this file, and who last changed it -- read off the events the
  // client already receives. Skip: "you can just push to the pill like we push
  // to chat", "it's just a different filter on events".
  //
  // This replaced a /:name/source-activity route polled every 1000ms per open
  // file, and then a bespoke signal:source-activity broadcast that was a second
  // push mechanism beside the one already here. Both are deleted.
  const events = useFleetEvents()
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
        case 'done':       label = 'compiling'; detail = `done ${signal.detail || ''}`.trim(); break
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
    // Mount seed: the replay arrives ~500ms after join and loses the race
    // whenever the pill mounts later, so a reloaded viewer would sit empty
    // mid-drain. The cached last value closes the race; the timestamp guard
    // makes a stale seed a no-op against live state already reduced.
    fetch(`/api/projects/${document.name}/signal/${encodeURIComponent('signal:build-queue')}`)
      .then(response => (response.ok ? response.json() : null))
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
  }, [])

  useEffect(() => {
    if (!showQueue) return
    function handleClick(e: MouseEvent) {
      if (queuePanelRef.current && !queuePanelRef.current.contains(e.target as Node)) {
        setShowQueue(false)
      }
    }
    window.document.addEventListener('pointerdown', handleClick, true)
    return () => window.document.removeEventListener('pointerdown', handleClick, true)
  }, [showQueue])

  let activityLabel = ''
  if (sourceActivity?.editors?.length) {
    const names = sourceActivity.editors.map(editor => editor.name)
    activityLabel = names.length === 1 ? `${names[0]} is editing` : `${names.join(', ')} are editing`
  } else if (sourceActivity?.lastChangedAt && sourceActivity.lastChangedBy) {
    activityLabel = `Not being edited · last changed ${timeLabel(sourceActivity.lastChangedAt)} by ${sourceActivity.lastChangedBy}`
  }

  const hasQueue = queue.current != null || queue.last != null
  const queueSummary = hasQueue
    ? queueSummaryLabel({ current: queue.current, last: queue.last, viewedSourceFile: viewedSource, recentTerminal })
    : null
  const legacy = buildProgressLabel({ visible, phase, detail, activityLabel })
  const lastCompact = hasQueue ? queueLastCompact({ last: queue.last }) : null
  // Active queue state wins over everything; a fresh terminal wins over
  // presence; live legacy state (churn, editing) wins over a stale result;
  // the stale result still shows rather than nothing, keeping the Last
  // section and its panel one glance away.
  const label = queueSummary || legacy || lastCompact
  if (!label) return null

  const sections = hasQueue
    ? queueDetailSections({ current: queue.current, last: queue.last, viewedSourceFile: viewedSource })
    : null

  return (
    <>
      <span
        className={'build-progress-text' + (hasQueue ? ' clickable' : '')}
        onPointerDown={e => e.stopPropagation()}
        onClick={hasQueue ? () => setShowQueue(shown => !shown) : undefined}
        title={hasQueue ? 'Build queue — click for Now / Next / Last result' : undefined}
      >
        {label}
      </span>
      {showQueue && sections && (
        <div
          className="build-queue-panel"
          ref={queuePanelRef}
          onPointerDown={e => e.stopPropagation()}
        >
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
          {rawLine && (
            <>
              <div className="build-queue-section">Diagnostics</div>
              <div className="build-queue-item diagnostic">{rawLine}</div>
            </>
          )}
        </div>
      )}
    </>
  )
}

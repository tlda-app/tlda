import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { stopEventPropagation, useEditor, useValue, type TLShapeId } from 'tldraw'
import { getSvgText, subscribeSvgText } from '../stores/svgTextStore'
import { readCompanion, readQuote, readingFraction, readingPage, returnEntry, type PaperLink } from '../leanReading'
import { requestReading } from '../leanReadingRequest'
import { renderReadingPassage } from '../readingQuoteMath'
import { LEAN_HEADER, LEAN_LINE, leanCheckSummary, leanPage } from '../classroom/paperLeanSource'
import { textWidth } from '../classroom/paperLeanCard'
import { fetchCrefNames } from '../docInfoCache'

function PaperReturn({ link, timestamp }: { link: PaperLink; timestamp?: number }) {
  const editor = useEditor()
  const shapeId = link.shapeId as TLShapeId
  const subscribe = useCallback((notify: () => void) => subscribeSvgText(shapeId, notify), [shapeId])
  const svg = useSyncExternalStore(subscribe, () => getSvgText(shapeId))
  const shape = useValue('Lean reading paper page', () => editor.getShape(shapeId), [editor, shapeId])
  const versionOf = (s: typeof shape) => {
    const p = s?.props as { compareRef?: string; compareHash7?: string } | undefined
    return p?.compareRef || p?.compareHash7
  }
  const available = String(shape?.type) === 'svg-page' && returnEntry(link, readingPage(link.project, svg, versionOf(shape)))
  const [problem, setProblem] = useState('')
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const focus = (id: TLShapeId | null) => {
    if (!id || !mounted.current) return false
    const current = editor.getShape(id)
    const bytes = getSvgText(id)
    if (String(current?.type) !== 'svg-page' || !bytes) return false
    const entry = returnEntry(link, readingPage(link.project, bytes, versionOf(current)))
    const bounds = editor.getShapePageBounds(id)
    if (!entry || !bounds) return false
    const root = new DOMParser().parseFromString(bytes, 'image/svg+xml').documentElement
    const at = readingFraction(root as unknown as SVGSVGElement, entry)
    if (at === null) return false
    editor.centerOnPoint({ x: bounds.x + bounds.w / 2, y: bounds.y + at * bounds.h })
    return true
  }
  return <><button type="button" disabled={!available && timestamp === undefined} title={link.entry.file + ' · line ' + link.entry.paperLine}
    onClick={event => {
      event.stopPropagation()
      setProblem('')
      if (focus(shapeId)) return
      const scrub = (window as any).__shadowScrubVersion
      if (timestamp === undefined || !scrub) { setProblem('Paper history is unavailable.'); return }
      scrub({ hash: link.revision, timestamp }, { project: link.project, target: link.target, page: link.page,
        finish: (id: TLShapeId | null) => {
          if (mounted.current && !focus(id)) setProblem('The original quote could not be located in this version.')
        } })
    }}>Back to paper</button>{problem && <span role="status">{problem}</span>}</>
}

// What \Cref prints for the labels a card names. Only the current build's
// theorem map gives names, so they are used only while the paper page this
// card came from shows the current build at the card's own revision.
function useCrefNames(link: PaperLink) {
  const editor = useEditor()
  const shapeId = link.shapeId as TLShapeId
  const subscribe = useCallback((notify: () => void) => subscribeSvgText(shapeId, notify), [shapeId])
  const svg = useSyncExternalStore(subscribe, () => getSvgText(shapeId))
  const current = useValue('Lean card paper page is current', () => {
    const shape = editor.getShape(shapeId)
    const p = shape?.props as { compareRef?: string; compareHash7?: string } | undefined
    return String(shape?.type) === 'svg-page' && !p?.compareRef && !p?.compareHash7
  }, [editor, shapeId])
  const same = current && !!returnEntry(link, readingPage(link.project, svg))
  const [named, setNamed] = useState<{ link: PaperLink; names: Record<string, string> } | null>(null)
  useEffect(() => {
    if (!same) return
    let active = true
    void fetchCrefNames(link.project, link.target).then(names => { if (active) setNamed({ link, names }) })
    return () => { active = false }
  }, [same, link])
  return same && named?.link === link ? named.names : null
}

/** A section of the ordinary text card, opened at its exact author line. */
export function LeanSourceBody({ link, height }: { link: PaperLink; height: number }) {
  const [source, setSource] = useState<Awaited<ReturnType<typeof readCompanion>>>()
  const [quote, setQuote] = useState<Awaited<ReturnType<typeof readQuote>>>()
  const [problem, setProblem] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const names = useCrefNames(link)
  useEffect(() => {
    const abort = new AbortController()
    void (async () => {
      const opened = await readCompanion(link, requestReading, abort.signal)
      if (abort.signal.aborted) return
      setSource(opened)
      const placement = await readQuote(link, opened.block.quotes, requestReading, abort.signal)
      if (!abort.signal.aborted) setQuote(placement)
    })().catch(error => { if (!abort.signal.aborted) setProblem(error.message) })
    return () => abort.abort()
  }, [link])
  // The cited file as the published reader shows it: coloured, the cited
  // lines marked, references in the paper's names.
  const lean = useMemo(() => source && leanPage({ text: source.text, path: link.entry.path, start: source.block.startLine, end: source.block.endLine,
    name: names?.[link.entry.label] || null, part: link.entry.part, status: link.entry.status, revision: link.revision, names: names || {}, measure: textWidth }), [source, names, link])
  // Opened with the card's heading in view where the cited line fits below
  // it; otherwise at the cited lines.
  useEffect(() => {
    const view = scroller.current
    if (view && lean) view.scrollTop = lean.citedTop + LEAN_LINE <= view.clientHeight ? 0 : lean.citedTop - LEAN_HEADER
  }, [lean])
  return <div style={{ height, overflow: 'hidden', display: 'flex', flexDirection: 'column', background: '#fff', color: '#222', pointerEvents: 'all' }}
    onPointerDown={stopEventPropagation} onWheel={stopEventPropagation}>
    <div><PaperReturn link={link} timestamp={source?.timestamp} /></div>
    {problem && <div role="status">{problem}</div>}
    {!source && !problem && <div role="status">Opening file…</div>}
    {source && <div>{link.entry.check ? leanCheckSummary(link.entry.check).text : 'No compilation recorded'}</div>}
    {quote?.status === 'matched' && <div>Quoted text matches</div>}
    {link.entry.passageLine !== undefined && link.entry.passageLine !== link.entry.paperLine &&
      <div>The rendered position of source line {link.entry.passageLine} is unavailable. Back to paper opens the heading on page {link.page}.</div>}
    {quote && quote.status !== 'matched' && <div style={{ maxHeight: '40%', overflow: 'auto' }}>
      <div>{quote.status === 'commentary' ? 'Author commentary' : quote.quotes.some(q => q.paperText) ? 'Quote differs' : 'Quote could not be placed'}</div>
      {quote.reason}
      {quote.quotes.map(q => <div key={q.line}>
        {q.paperText && <><div>Paper</div><div dangerouslySetInnerHTML={{ __html: renderReadingPassage(q.paperText, q.paperChanges) }} /></>}
        <div>File quotes</div><div dangerouslySetInnerHTML={{ __html: renderReadingPassage(q.quote, q.quoteChanges) }} />
      </div>)}
    </div>}
    {lean && <div ref={scroller} style={{ position: 'relative', overflow: 'auto', flex: 1 }}>
      {/* Inert, as the reader's card is: a copy to read, not a page to run. */}
      <iframe title={`${link.entry.path} · Lean`} srcDoc={lean.html} sandbox=""
        style={{ display: 'block', width: lean.cssW, height: lean.cssH, border: 0, background: 'transparent', pointerEvents: 'none' }} />
    </div>}
  </div>
}

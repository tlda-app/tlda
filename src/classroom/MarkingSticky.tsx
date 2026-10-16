/**
 * Marking: picking a student's answer opens it for inspection. Record on the
 * answer starts a sticky in the marker's own layer, holding solution and answer.
 *
 * Both are copied out of their documents whole (src/sticky/htmlSnapshot.ts),
 * unfolded, with their figures inlined, and placed in the sticky: the solution
 * exactly over the solution in the chapter, the answer beside it on the right.
 * The marker writes over them; wrapping makes one sticky of what was written,
 * so the frame is the bounding box of the two callouts and the ink together.
 * See docs/layer-to-frame.md.
 *
 * Inspection uses the same carried HTML, locally, without writing a shape or
 * requesting a microphone. Record asks for the microphone in its own click
 * (required by Safari), then hands those copies to the existing sticky path.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createShapeId, stopEventPropagation, useValue, type Editor, type TLShapePartial } from 'tldraw'
import type { ActiveMarkingPair } from './useSolutionChapterMarking'
import { ANSWER_DOCUMENT_CSS, clearStudentAnswers } from './solutionMarking'
import { hasWrappedMarking } from './markingSelection'
import { buildHtmlSnapshot, type HtmlSnapshot } from '../sticky/htmlSnapshot'
import { getStickySession, setStickySession, startSticky, subscribeStickySession, type StickyMarks } from '../sticky/stickySession'
import { HtmlSnapshotBody } from '../shapes/HtmlSnapshotBody'
import './MarkingSticky.css'

/** Space between the solution and the answer, in the chapter's CSS pixels. */
const GAP_CSS = 24

function marksOf(pick: { assignmentId: string; studentId: string; exerciseId: string; displayName: string }): StickyMarks {
  return { assignmentId: pick.assignmentId, studentId: pick.studentId, problemId: `ans-${pick.exerciseId}`, studentName: pick.displayName }
}

/** The solution callout a pair wraps, as rendered in the chapter. */
function solutionOf(pair: ActiveMarkingPair): HTMLElement | null {
  return pair.wrapper.querySelector<HTMLElement>(':scope > .callout-solution')
    ?? pair.wrapper.querySelector<HTMLElement>('.callout-solution')
}

/** The solution's markup without the marking chrome the chapter added to it. */
function solutionMarkup(solution: HTMLElement): string {
  const copy = solution.cloneNode(true) as HTMLElement
  for (const chrome of copy.querySelectorAll('[class^="tlda-marking"], [class*=" tlda-marking"]')) chrome.remove()
  return copy.outerHTML
}

/**
 * Where an element of the chapter sits on the page: its page rectangle, and
 * how many page units one of the chapter's CSS pixels is.
 */
function pageRectOf(element: HTMLElement, editor: Editor) {
  const frame = element.ownerDocument.defaultView?.frameElement as HTMLIFrameElement | null
  if (!frame) return null
  const rect = element.getBoundingClientRect()
  const frameRect = frame.getBoundingClientRect()
  if (!frame.offsetWidth || !rect.width) return null
  const scale = frameRect.width / frame.offsetWidth
  const left = frameRect.left + (frame.clientLeft + rect.left) * scale
  const top = frameRect.top + (frame.clientTop + rect.top) * scale
  const topLeft = editor.screenToPage({ x: left, y: top })
  const bottomRight = editor.screenToPage({ x: left + rect.width * scale, y: top + rect.height * scale })
  const w = bottomRight.x - topLeft.x
  return { x: topLeft.x, y: topLeft.y, w, cssW: rect.width, pagePerCss: w / rect.width }
}

function markingSeed(pair: ActiveMarkingPair, placed: NonNullable<ReturnType<typeof pageRectOf>>, solutionCopy: HtmlSnapshot, answerCopy: HtmlSnapshot): TLShapePartial[] {
  const { x, y, w, pagePerCss } = placed
  return [
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x,
      y,
      props: { w, h: solutionCopy.cssH * w / solutionCopy.cssW, cssW: solutionCopy.cssW, cssH: solutionCopy.cssH, html: solutionCopy.html, label: `Solution ${pair.exerciseId}` },
    },
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x: x + w + GAP_CSS * pagePerCss,
      y,
      props: { w, h: answerCopy.cssH * w / answerCopy.cssW, cssW: answerCopy.cssW, cssH: answerCopy.cssH, html: answerCopy.html, label: pair.displayName },
    },
  ]
}

/** A local inspection of the carried answer; it never enters a synced store. */
function MarkingAnswer({ pair, editor, onRecord }: {
  pair: ActiveMarkingPair
  editor: Editor
  onRecord: (pair: ActiveMarkingPair, seed: TLShapePartial[], warning: string | null) => void
}) {
  const [attempt, setAttempt] = useState(0)
  const [prepared, setPrepared] = useState<{ pair: ActiveMarkingPair; attempt: number;
    copies?: { solution: HtmlSnapshot; answer: HtmlSnapshot }; error?: string } | null>(null)
  const current = prepared?.pair === pair && prepared.attempt === attempt ? prepared : null
  const copies = current?.copies
  const error = current?.error
  // Follow the same page and camera as the native callout. Page-shape changes
  // include the chapter's measured height after a callout opens or closes.
  const layout = useValue('answer inspection position', () => ({
    camera: editor.getCamera(), pages: editor.getCurrentPageShapes(),
  }), [editor])
  type Placement = NonNullable<ReturnType<typeof pageRectOf>> & { left: number; top: number; zoom: number }
  const [placed, setPlaced] = useState<Placement | null>(null)
  useEffect(() => {
    // Measure after the canvas applies its camera/page transforms to the DOM,
    // rather than inside the state reaction that precedes those transforms.
    const frame = requestAnimationFrame(() => {
      const solution = solutionOf(pair)
      const rect = solution && pageRectOf(solution, editor)
      if (!rect) { setPlaced(null); return }
      const position = editor.pageToViewport({ x: rect.x + rect.w + GAP_CSS * rect.pagePerCss, y: rect.y })
      setPlaced({ ...rect, left: position.x, top: position.y, zoom: editor.getZoomLevel() })
    })
    return () => cancelAnimationFrame(frame)
  }, [editor, pair, layout])
  useEffect(() => {
    let cancelled = false
    const solution = solutionOf(pair)
    const rect = solution && pageRectOf(solution, editor)
    if (!solution || !rect) return
    const chapter = solution.ownerDocument
    void Promise.all([
      buildHtmlSnapshot({ markup: solutionMarkup(solution), baseUrl: chapter.baseURI, chapter, cssW: rect.cssW }),
      buildHtmlSnapshot({ markup: pair.answerMarkup, baseUrl: chapter.baseURI, chapter, cssW: rect.cssW,
        extraCss: [ANSWER_DOCUMENT_CSS, '.tlda-marking-answer-header { padding-inline-end: 6rem !important; }'] }),
    ]).then(([solution, answer]) => {
      if (!cancelled) setPrepared({ pair, attempt, copies: { solution, answer } })
    }).catch(failure => {
      if (!cancelled) setPrepared({ pair, attempt, error: `The answer could not be prepared: ${(failure as Error).message}` })
    })
    return () => { cancelled = true }
  }, [pair, editor, attempt])

  if (!placed) return null
  const answer = copies?.answer
  const linked = copies ? [...copies.solution.linked, ...copies.answer.linked] : []
  const start = () => {
    const solution = solutionOf(pair)
    const current = solution && pageRectOf(solution, editor)
    if (!copies || !current) return
    // No fetch/await before this callback: the Record click is the microphone
    // gesture. Coordinates are measured again after the reader's setup/pan.
    const warning = linked.length
      ? `Copied with ${linked.length} part(s) still linked to where they came from, because they could not be fetched: ${linked.slice(0, 3).join('; ')}${linked.length > 3 ? '; …' : ''}`
      : null
    onRecord(pair, markingSeed(pair, current, copies.solution, copies.answer), warning)
  }
  return createPortal(
    <div className="tlda-marking-inspection" style={{ left: placed.left, top: placed.top, width: placed.w,
      height: answer ? answer.cssH * placed.w / answer.cssW : undefined,
      transform: `scale(${placed.zoom})` }}>
      {answer ? <HtmlSnapshotBody shape={{ id: '', type: 'html-snapshot', props: {
        w: placed.w, h: answer.cssH * placed.w / answer.cssW, cssW: answer.cssW,
        cssH: answer.cssH, html: answer.html, label: pair.displayName,
      } }} /> : <div role={error ? 'alert' : 'status'}>{error || `Preparing ${pair.displayName}’s answer…`}
        {error && <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry answer</button>}
      </div>}
      {answer && <button className="tlda-marking-record" type="button" onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}
        onClick={event => { event.stopPropagation(); start() }}>Record</button>}
      {linked.length > 0 && <div className="tlda-marking-inspection-warning" role="status">
        {linked.length} part(s) could not be embedded and remain linked: {linked.slice(0, 3).join('; ')}
      </div>}
    </div>, editor.getContainer(),
  )
}

export function MarkingSticky({ pairs, editor }: { pairs: ActiveMarkingPair[]; editor: Editor }) {
  const open = useRef<{ pair: ActiveMarkingPair; recorded: boolean } | null>(null)
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)

  // The session ended. Wrapped, the sticky stays on screen under its pick.
  // Discarded, there is nothing to show and the pick goes back to nobody.
  // The wrapped shape lands in the layer a moment after the session ends,
  // so the question is asked after that moment.
  useEffect(() => {
    if (!open.current) return
    if (session.status === 'recording') open.current.recorded = true
    if (session.status !== 'idle') return
    const { pair, recorded } = open.current
    open.current = null
    // A refused microphone leaves the inspected answer and Record available.
    if (!recorded) return
    const timer = window.setTimeout(() => {
      if (!hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)) clearStudentAnswers(pair.wrapper.ownerDocument)
    }, 500)
    return () => window.clearTimeout(timer)
  }, [session.status])

  const record = (pair: ActiveMarkingPair, seed: TLShapePartial[], warning: string | null) => {
    if (getStickySession().status !== 'idle') return
    open.current = { pair, recorded: false }
    void startSticky(pair.solutionsDocKey, { seed, seedFrom: editor, inMine: true, marks: marksOf(pair) }).then(() => {
      const active = getStickySession()
      if (warning && active.status === 'recording' && active.doc === pair.solutionsDocKey
        && active.marks?.studentId === pair.studentId && active.marks.problemId === `ans-${pair.exerciseId}`) {
        setStickySession({ error: warning })
      }
    })
  }
  if (session.status !== 'idle') return null
  return <>{pairs.filter(pair => !hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)).map(pair =>
    <MarkingAnswer key={`${pair.exerciseId}:${pair.studentId}`} pair={pair} editor={editor} onRecord={record} />)}</>
}

/**
 * Marking: picking a student's answer opens writable solution/answer copies in
 * the marker's own layer. The contextual panel saves, navigates and optionally
 * starts recording on that same canvas.
 *
 * Both are copied out of their documents whole (src/sticky/htmlSnapshot.ts),
 * unfolded, with their figures inlined, and placed in the sticky: the solution
 * exactly over the solution in the chapter, the answer beside it on the right.
 * The marker writes over them; wrapping makes one sticky of what was written,
 * so the frame is the bounding box of the two callouts and the ink together.
 * See docs/layer-to-frame.md.
 *
 * No microphone is requested until Record. Unrecorded work uses the same take
 * format at zero duration; save-before-navigation waits for the existing Wrap.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createShapeId, stopEventPropagation, type Editor, type TLShapePartial } from 'tldraw'
import type { ActiveMarkingPair } from './useSolutionChapterMarking'
import { ANSWER_DOCUMENT_CSS, type MarkingNavigation } from './solutionMarking'
import { hasWrappedMarking, setMarkingControlsHost, wrappedMarking } from './markingSelection'
import { buildHtmlSnapshot, type HtmlSnapshot } from '../sticky/htmlSnapshot'
import { getStickySession, setStickySession, startSticky, subscribeStickySession, recordSticky, saveSticky, discardSticky, type StickyMarks } from '../sticky/stickySession'
import { getRecorderState, pauseRecording, resumeRecording, subscribeRecorder } from '../recording/recorder'
import { markingSaveAction, saveMarking } from './saveMarking'
import { classroomApi } from './api'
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
  const { x, y, pagePerCss } = placed
  const solutionW = solutionCopy.cssW * pagePerCss
  const answerW = answerCopy.cssW * pagePerCss
  return [
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x,
      y,
      props: { w: solutionW, h: solutionCopy.cssH * pagePerCss, cssW: solutionCopy.cssW, cssH: solutionCopy.cssH, html: solutionCopy.html, label: `Solution ${pair.exerciseId}` },
    },
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x: x + solutionW + GAP_CSS * pagePerCss,
      y,
      props: { w: answerW, h: answerCopy.cssH * pagePerCss, cssW: answerCopy.cssW, cssH: answerCopy.cssH, html: answerCopy.html, label: pair.displayName },
    },
  ]
}

/** Prepare the carried copies, then open the existing writable sticky. */
function MarkingAnswer({ pair, editor, onOpen }: {
  pair: ActiveMarkingPair
  editor: Editor
  onOpen: (pair: ActiveMarkingPair, seed: TLShapePartial[], warning: string | null) => void
}) {
  const [attempt, setAttempt] = useState(0)
  const [prepared, setPrepared] = useState<{ pair: ActiveMarkingPair; attempt: number;
    copies?: { solution: HtmlSnapshot; answer: HtmlSnapshot }; error?: string } | null>(null)
  const current = prepared?.pair === pair && prepared.attempt === attempt ? prepared : null
  const copies = current?.copies
  const error = current?.error
  useEffect(() => {
    let cancelled = false
    const solution = solutionOf(pair)
    const rect = solution && pageRectOf(solution, editor)
    if (!solution || !rect) return
    const chapter = solution.ownerDocument
    void Promise.all([
      buildHtmlSnapshot({ markup: solutionMarkup(solution), baseUrl: chapter.baseURI, chapter, cssW: rect.cssW, expandWidth: true }),
      buildHtmlSnapshot({ markup: pair.answerMarkup, baseUrl: chapter.baseURI, chapter, cssW: rect.cssW,
        extraCss: [ANSWER_DOCUMENT_CSS], expandWidth: true }),
    ]).then(([solution, answer]) => {
      if (!cancelled) setPrepared({ pair, attempt, copies: { solution, answer } })
    }).catch(failure => {
      if (!cancelled) setPrepared({ pair, attempt, error: `The answer could not be prepared: ${(failure as Error).message}` })
    })
    return () => { cancelled = true }
  }, [pair, editor, attempt])

  useEffect(() => {
    const solution = solutionOf(pair)
    const current = solution && pageRectOf(solution, editor)
    if (!copies || !current) return
    const linked = [...copies.solution.linked, ...copies.answer.linked]
    // Measure again after resources load, so a pan during preparation is kept.
    const warning = linked.length
      ? `Copied with ${linked.length} part(s) still linked to where they came from, because they could not be fetched: ${linked.slice(0, 3).join('; ')}${linked.length > 3 ? '; …' : ''}`
      : null
    onOpen(pair, markingSeed(pair, current, copies.solution, copies.answer), warning)
  }, [copies, pair, editor, onOpen])
  return !copies ? <div role={error ? 'alert' : 'status'}>{error || `Preparing ${pair.displayName}’s answer…`}
    {error && <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry answer</button>}</div> : null
}

/** The same installed pencil, foregrounded even with the context panel closed. */
function MarkingPencil({ pair, editor }: { pair: ActiveMarkingPair; editor: Editor }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!host.current || !pair.navigation) return
    const target = host.current
    const { anchor, restore } = pair.navigation.rehostControl(target)
    const doc = anchor.ownerDocument
    const frame = doc.defaultView?.frameElement as HTMLIFrameElement | null
    const container = editor.getContainer()
    let raf: number | null = null
    let disposed = false
    const place = () => {
      raf = null
      if (disposed) return
      const rect = anchor.getBoundingClientRect()
      target.hidden = !frame?.isConnected || !frame.offsetWidth || !anchor.isConnected || !rect.width || !rect.height
      if (!frame || target.hidden) return
      const frameRect = frame.getBoundingClientRect()
      const parent = container.getBoundingClientRect()
      const scale = frameRect.width / frame.offsetWidth
      target.style.left = `${frameRect.left + (frame.clientLeft + rect.left) * scale - parent.left}px`
      target.style.top = `${frameRect.top + (frame.clientTop + rect.top) * scale - parent.top}px`
      target.style.transform = `scale(${scale})`
    }
    const schedule = () => { if (!disposed && raf === null) raf = requestAnimationFrame(place) }
    const stop = editor.store.listen(schedule)
    const observer = new MutationObserver(schedule)
    observer.observe(doc.documentElement, { attributes: true, childList: true, subtree: true })
    const resize = new ResizeObserver(schedule)
    resize.observe(container)
    if (frame) resize.observe(frame)
    doc.defaultView?.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    place()
    return () => {
      disposed = true
      if (raf !== null) cancelAnimationFrame(raf)
      stop(); observer.disconnect(); resize.disconnect()
      doc.defaultView?.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      restore()
    }
  }, [pair, editor])
  return createPortal(<div ref={host} className="tlda-marking-control-host"
    onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
    onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation} onDoubleClick={stopEventPropagation} />, editor.getContainer())
}

export function MarkingSticky({ pairs, editor, context }: { pairs: ActiveMarkingPair[]; editor: Editor;
  context: { exerciseId: string; navigation: MarkingNavigation } | null }) {
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  const recorder = useSyncExternalStore(subscribeRecorder, () => getRecorderState(session.token))
  const listHost = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [, refreshChoices] = useState(0)
  const pair = pairs.find(pair => pair.navigation === context?.navigation)
  const nav = context?.navigation
  const exerciseId = context?.exerciseId
  const actionsHost = useCallback((element: HTMLDivElement | null) => {
    if (exerciseId) setMarkingControlsHost(`ans-${exerciseId}`, element)
  }, [exerciseId])
  useEffect(() => {
    let cancelled = false
    if (nav && listHost.current) void nav.openList(listHost.current).then(() => {
      if (!cancelled) refreshChoices(value => value + 1)
    })
    return () => { cancelled = true }
  }, [context, nav])
  const openWriting = (pair: ActiveMarkingPair, seed: TLShapePartial[], warning: string | null) => {
    if (getStickySession().status !== 'idle') return
    void startSticky(pair.solutionsDocKey, { record: false, seed, seedFrom: editor, inMine: true, marks: marksOf(pair) }).then(() => {
      const active = getStickySession()
      if (warning && active.status === 'writing' && active.doc === pair.solutionsDocKey
        && active.marks?.studentId === pair.studentId && active.marks.problemId === `ans-${pair.exerciseId}`) {
        setStickySession({ error: warning })
      }
    })
  }
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  // "Save & next" is the moment a submission becomes Marked. Stepping alone
  // moved the sticky on and left the gradebook row at Handed in: the server's
  // grade route existed and nothing in the browser called it, so "Marked" was
  // a status no action could reach. Save first, then record the status only
  // when a marking was actually placed for this student, then step.
  const saveAndNext = async () => {
    if (!pair || !nav) return
    const { index, total } = nav.position()
    await saveMarking({
      save: saveSticky,
      hasSavedMarking: () => hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId),
      grade: () => classroomApi.grade(pair.assignmentId, pair.studentId),
      advance: markingSaveAction(index, total, true).hasNext ? () => nav.step(1) : undefined,
    })
  }
  const returnWork = async () => {
    if (!pair || !await saveSticky()) return
    const saved = wrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)
    if (!saved) throw new Error('Feedback was not placed; nothing was returned.')
    const marks = (saved.shape.meta as unknown as { marks: StickyMarks & { bookRoomId: string } }).marks
    const result = await classroomApi.returnSticky(marks.assignmentId, marks.studentId, {
      problemId: marks.problemId, bookRoomId: marks.bookRoomId, sticky: saved.shape,
    })
    saved.editor.store.update(saved.shape.id, record => ({ ...record, meta: { ...record.meta,
      marks: { ...marks, returned: { recordingId: result.returnedSticky.recordingId, at: new Date().toISOString() } },
    } }))
  }
  const pencils = pairs.map(pair => <MarkingPencil key={`${pair.exerciseId}:${pair.contentRef}`} pair={pair} editor={editor} />)
  if (!context || !nav) return <>{pencils}</>
  const { index, total } = nav.position()
  const saving = session.status === 'wrapping' && !session.saveFailed
  const disabled = busy || saving || session.status === 'starting'
  const saved = !!pair && hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)
  const saveAction = markingSaveAction(index, total, !disabled && !!pair && (saved || session.status !== 'idle'))
  const status = session.status === 'wrapping' ? session.saveFailed ? 'Save failed · ink kept' : 'Saving…'
    : session.status === 'starting' ? 'Starting recording…'
    : session.status === 'recording' ? 'Recording'
    : session.status === 'writing' ? 'Writing · not recorded'
    : !pair ? 'Choose a student' : saved ? 'Saved' : 'Preparing answer…'
  return <>{pencils}{createPortal(<aside className="tlda-marking-panel" aria-label="Marking controls" data-exercise={context.exerciseId}
    onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
    onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation} onDoubleClick={stopEventPropagation}>
    <strong>{pair?.displayName || 'Mark this solution'}</strong>
    <div className="tlda-marking-panel-actions">
      <button type="button" disabled={disabled || index <= 0} onClick={() => void run(() => nav.step(-1))}>Previous</button>
      <span>{index + 1}/{total}</span>
      <button type="button" disabled={saveAction.disabled} onClick={() => void run(saveAndNext)}>{saveAction.label}</button>
      <button type="button" disabled={disabled} onClick={() => { if (listHost.current) void nav.openList(listHost.current) }}>Students</button>
    </div>
    <div ref={listHost} className="tlda-marking-panel-list tlda-scroll" />
    {pair && session.status === 'idle' && !saved
      && <MarkingAnswer pair={pair} editor={editor} onOpen={openWriting} />}
    <div className="tlda-marking-panel-actions">
      <button type="button" disabled={disabled || session.status !== 'writing'} onClick={() => void recordSticky()}>Record</button>
      {session.token && <button type="button" disabled={disabled || session.status !== 'recording'}
        onClick={() => recorder.paused ? resumeRecording(session.token) : pauseRecording(session.token)}>{recorder.paused ? 'Resume' : 'Pause'}</button>}
      <button type="button" disabled={disabled || session.status === 'idle'} onClick={() => void run(saveSticky)}>{session.saveFailed && session.status === 'wrapping' ? 'Retry save' : 'Wrap / save'}</button>
      {session.status !== 'idle' && <button type="button" disabled={disabled || !pair} onClick={() => void run(returnWork)}>Return</button>}
      {session.status !== 'idle' && <button type="button" disabled={disabled} onClick={() => {
        discardSticky(); void run(() => nav.select(null))
      }}>Discard</button>}
      <button type="button" disabled={disabled} onClick={() => void run(() => nav.select(null))}>Close</button>
    </div>
    <div ref={actionsHost} className="tlda-marking-saved-actions" />
    <span role="status">{status}</span>
    {(session.error || error) && <div role="alert">{error || session.error}</div>}
  </aside>, editor.getContainer())}</>
}

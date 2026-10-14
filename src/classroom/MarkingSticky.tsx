/**
 * Marking: picking a student's answer opens a sticky in the marker's own
 * layer, already holding the solution and the answer.
 *
 * Both are copied out of their documents whole (src/sticky/htmlSnapshot.ts),
 * unfolded, with their figures inlined, and placed in the sticky: the solution
 * exactly over the solution in the chapter, the answer beside it on the right.
 * The marker writes over them; wrapping makes one sticky of what was written,
 * so the frame is the bounding box of the two callouts and the ink together.
 * See docs/layer-to-frame.md.
 *
 * TWO MOMENTS. The sticky's recording starts inside the pick's own click
 * (`beginMarkingSticky`), because that is when the browser lets a page ask for
 * the microphone: Safari refuses the request made after the answer has been
 * fetched, with the same error a denial carries. The copies are placed when the
 * answer arrives (`MarkingSticky`), into the sticky that is already running.
 *
 * This is the whole of what a pick shows. There is no other rendering of a
 * student's answer on the page: when the sticky is wrapped or discarded, the
 * pick is cleared and the solution callout reads "no answer" again, so the
 * next pick on that exercise opens a fresh sticky.
 */

import { useEffect, useRef, useSyncExternalStore } from 'react'
import { createShapeId, type Editor, type TLShapePartial } from 'tldraw'
import type { ActiveMarkingPair, MarkingPick } from './useSolutionChapterMarking'
import { ANSWER_DOCUMENT_CSS, clearStudentAnswers } from './solutionMarking'
import { hasWrappedMarking } from './markingSelection'
import { buildHtmlSnapshot } from '../sticky/htmlSnapshot'
import { discardSticky, getStickySession, setStickySession, startSticky, subscribeStickySession, type StickyMarks } from '../sticky/stickySession'

/** Space between the solution and the answer, in the chapter's CSS pixels. */
const GAP_CSS = 24

function marksOf(pick: { assignmentId: string; studentId: string; exerciseId: string; displayName: string }): StickyMarks {
  return { assignmentId: pick.assignmentId, studentId: pick.studentId, problemId: `ans-${pick.exerciseId}`, studentName: pick.displayName }
}

/**
 * Start the marking sticky, inside the click that picked the student.
 *
 * Nothing is copied yet: the answer is still being fetched. The session
 * carries whose answer this is, so the copies that follow can tell they belong
 * to it, and so Return knows the student.
 */
export function beginMarkingSticky(projectName: string, pick: MarkingPick): void {
  void startSticky(projectName, { seed: [], inMine: true, marks: marksOf(pick) })
}

/** Whether the running sticky is the one this pair's pick started. */
function sessionIsFor(pair: ActiveMarkingPair): boolean {
  const session = getStickySession()
  if (session.status === 'idle' || !session.marks) return false
  return session.marks.studentId === pair.studentId && session.marks.problemId === `ans-${pair.exerciseId}`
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

/**
 * Place the copies into the running sticky. False when they could not be
 * built, with the reason on the sticky bar; the sticky is then dropped, since
 * a marking sticky with nothing to mark is not one.
 */
async function seedMarkingSticky(pair: ActiveMarkingPair, editor: Editor): Promise<boolean> {
  const solution = solutionOf(pair)
  const placed = solution ? pageRectOf(solution, editor) : null
  if (!solution || !placed) {
    discardSticky()
    setStickySession({ error: `The solution to ${pair.exerciseId} is not on screen to copy, so no marking sticky was opened. Scroll it into view and pick ${pair.displayName} again.` })
    return false
  }
  const chapter = solution.ownerDocument
  const [solutionCopy, answerCopy] = await Promise.all([
    buildHtmlSnapshot({ markup: solutionMarkup(solution), baseUrl: chapter.baseURI, chapter, cssW: placed.cssW }),
    buildHtmlSnapshot({ markup: pair.answerMarkup, baseUrl: chapter.baseURI, chapter, cssW: placed.cssW, extraCss: [ANSWER_DOCUMENT_CSS] }),
  ])
  // The pick may have been discarded, or another one started, while the copies were built.
  if (!sessionIsFor(pair)) return false
  const { x, y, w, pagePerCss } = placed
  const seed: TLShapePartial[] = [
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x,
      y,
      props: { w, h: solutionCopy.cssH * pagePerCss, cssW: solutionCopy.cssW, cssH: solutionCopy.cssH, html: solutionCopy.html, label: `Solution ${pair.exerciseId}` },
    },
    {
      id: createShapeId(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      type: 'html-snapshot' as any,
      x: x + w + GAP_CSS * pagePerCss,
      y,
      props: { w, h: answerCopy.cssH * pagePerCss, cssW: answerCopy.cssW, cssH: answerCopy.cssH, html: answerCopy.html, label: pair.displayName },
    },
  ]
  // Page coordinates of the document's editor: the bar moves them into the layer.
  setStickySession({ seed, seedFrom: editor })
  const linked = [...solutionCopy.linked, ...answerCopy.linked]
  if (linked.length) {
    setStickySession({ error: `Copied with ${linked.length} part(s) still linked to where they came from, because they could not be fetched: ${linked.slice(0, 3).join('; ')}${linked.length > 3 ? '; …' : ''}` })
  }
  return true
}

export function MarkingSticky({ pairs, editor }: {
  pairs: ActiveMarkingPair[]
  editor: Editor
}) {
  // Pairs are rebuilt as objects when picked, so an object never seen before is
  // a pick — including picking the same student again.
  const seen = useRef(new WeakSet<ActiveMarkingPair>())
  // The pair whose sticky is open, so its pick can be cleared when it closes.
  const open = useRef<ActiveMarkingPair | null>(null)
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)

  useEffect(() => {
    const fresh = pairs.filter(pair => !seen.current.has(pair))
    for (const pair of fresh) seen.current.add(pair)
    if (fresh.length !== 1) return
    const pair = fresh[0]
    // A student who already has a wrapped sticky: the pick showed it, as is.
    if (hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)) return
    // Otherwise the pick started the sticky; if it is not running, the
    // microphone was refused (the bar says so) or another sticky was open,
    // and the pick has nothing to show.
    if (!sessionIsFor(pair)) {
      clearStudentAnswers(pair.wrapper.ownerDocument)
      return
    }
    void seedMarkingSticky(pair, editor).then(seeded => {
      if (seeded) open.current = pair
      else clearStudentAnswers(pair.wrapper.ownerDocument)
    })
  }, [pairs, editor])

  // The session ended. Wrapped, the sticky stays on screen under its pick.
  // Discarded, there is nothing to show and the pick goes back to nobody.
  // The wrapped shape lands in the layer a moment after the session ends,
  // so the question is asked after that moment.
  useEffect(() => {
    if (session.status !== 'idle' || !open.current) return
    const pair = open.current
    open.current = null
    const timer = window.setTimeout(() => {
      if (!hasWrappedMarking(`ans-${pair.exerciseId}`, pair.studentId)) clearStudentAnswers(pair.wrapper.ownerDocument)
    }, 500)
    return () => window.clearTimeout(timer)
  }, [session.status])
  return null
}

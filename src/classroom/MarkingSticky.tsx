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
 * This is the whole of what a pick shows. There is no other rendering of a
 * student's answer on the page: when the sticky is wrapped or discarded, the
 * pick is cleared and the solution callout reads "no answer" again, so the
 * next pick on that exercise opens a fresh sticky.
 */

import { useEffect, useRef } from 'react'
import { createShapeId, type Editor, type TLShapePartial } from 'tldraw'
import type { ActiveMarkingPair } from './useSolutionChapterMarking'
import { ANSWER_DOCUMENT_CSS, clearStudentAnswers } from './solutionMarking'
import { buildHtmlSnapshot } from '../sticky/htmlSnapshot'
import { getStickySession, setStickySession, startSticky, subscribeStickySession } from '../sticky/stickySession'
import { useSyncExternalStore } from 'react'

/** Space between the solution and the answer, in the chapter's CSS pixels. */
const GAP_CSS = 24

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

/** Opens the sticky; false when nothing was opened, with the reason on the sticky bar. */
async function openMarkingSticky(pair: ActiveMarkingPair, editor: Editor, projectName: string): Promise<boolean> {
  const solution = solutionOf(pair)
  const placed = solution ? pageRectOf(solution, editor) : null
  if (!solution || !placed) {
    setStickySession({ error: `The solution to ${pair.exerciseId} is not on screen to copy, so no marking sticky was opened. Scroll it into view and pick ${pair.displayName} again.` })
    return false
  }
  const chapter = solution.ownerDocument
  const [solutionCopy, answerCopy] = await Promise.all([
    buildHtmlSnapshot({ markup: solutionMarkup(solution), baseUrl: chapter.baseURI, chapter, cssW: placed.cssW }),
    buildHtmlSnapshot({ markup: pair.answerMarkup, baseUrl: chapter.baseURI, chapter, cssW: placed.cssW, extraCss: [ANSWER_DOCUMENT_CSS] }),
  ])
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
  await startSticky(projectName, {
    seed,
    inMine: true,
    marks: { assignmentId: pair.assignmentId, studentId: pair.studentId, problemId: `ans-${pair.exerciseId}`, studentName: pair.displayName },
  })
  const linked = [...solutionCopy.linked, ...answerCopy.linked]
  if (linked.length) {
    setStickySession({ error: `Copied with ${linked.length} part(s) still linked to where they came from, because they could not be fetched: ${linked.slice(0, 3).join('; ')}${linked.length > 3 ? '; …' : ''}` })
  }
  // `startSticky` refuses — a sticky already open, no microphone — by ending
  // the session with the reason, so "did one open" is whether it is running.
  return getStickySession().status !== 'idle'
}

export function MarkingSticky({ pairs, editor, projectName }: {
  pairs: ActiveMarkingPair[]
  editor: Editor
  projectName: string
}) {
  // Pairs are rebuilt as objects when picked, so an object never seen before is
  // a pick — including picking the same student again.
  const seen = useRef(new WeakSet<ActiveMarkingPair>())
  // The pair whose sticky is open, so its pick can be cleared when it closes.
  const open = useRef<ActiveMarkingPair | null>(null)
  useEffect(() => {
    const fresh = pairs.filter(pair => !seen.current.has(pair))
    for (const pair of fresh) seen.current.add(pair)
    if (fresh.length !== 1) return
    const pair = fresh[0]
    void openMarkingSticky(pair, editor, projectName).then(opened => {
      if (opened) open.current = pair
      else clearStudentAnswers(pair.wrapper.ownerDocument)
    })
  }, [pairs, editor, projectName])

  // Wrapped or discarded: the pick goes back to nobody. The sticky is now the
  // only thing that shows that student, and a label still naming them beside
  // an empty margin would say otherwise.
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  useEffect(() => {
    if (session.status !== 'idle' || !open.current) return
    const pair = open.current
    open.current = null
    clearStudentAnswers(pair.wrapper.ownerDocument)
  }, [session.status])
  return null
}

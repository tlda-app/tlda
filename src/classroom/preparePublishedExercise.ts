import { buildHtmlSnapshot } from '../sticky/htmlSnapshot'
import { exerciseIdForSolution } from './solutionMarking'
import type { PreparedExercise } from './prepareExercise'

/** Published course content uses the existing same-origin snapshot path; student work never does. */
export async function preparePublishedExercise(frame: HTMLIFrameElement, sourceUrl: string, publicationBase: string,
  exerciseId: string, signal: AbortSignal): Promise<PreparedExercise> {
  const expected = new URL(sourceUrl)
  const base = new URL(publicationBase)
  const loaded = new URL(frame.src)
  if (expected.origin !== window.location.origin || expected.origin !== base.origin || !expected.pathname.startsWith(base.pathname)
    || expected.search || expected.hash || loaded.origin !== expected.origin || loaded.pathname !== expected.pathname)
    throw new Error('The solution frame is not the selected published course page.')
  const doc = frame.contentDocument
  if (!doc || new URL(doc.URL).pathname !== expected.pathname) throw new Error('The published solution is not loaded.')
  signal.throwIfAborted()
  const solutions = [...doc.querySelectorAll<HTMLElement>('.callout-solution')]
    .filter(solution => !solution.parentElement?.closest('.callout-solution') && exerciseIdForSolution(solution, doc) === exerciseId)
  const selected = solutions[0]
  if (solutions.length !== 1 || !selected) throw new Error('The selected published solution is missing or ambiguous.')
  const rectangle = () => {
    if (!selected.isConnected || frame.contentDocument !== doc) throw new Error('The published solution changed during preparation.')
    const box = selected.getBoundingClientRect()
    const rect = { x: box.x + (doc.defaultView?.scrollX || 0), y: box.y + (doc.defaultView?.scrollY || 0), w: box.width, h: box.height }
    if (!Object.values(rect).every(Number.isFinite) || rect.w <= 0 || rect.h <= 0)
      throw new Error('The published solution has no measurable rectangle; open it first.')
    return rect
  }
  const before = rectangle()
  const copy = selected.cloneNode(true) as HTMLElement
  for (const chrome of copy.querySelectorAll('[class^="tlda-marking"], [class*=" tlda-marking"]')) chrome.remove()
  const snapshot = await buildHtmlSnapshot({ markup: copy.outerHTML, baseUrl: doc.baseURI, chapter: doc, cssW: before.w, expandWidth: true })
  signal.throwIfAborted()
  if (snapshot.linked.length) throw new Error(`The published solution could not carry ${snapshot.linked.length} resource(s).`)
  const rect = rectangle()
  if ((Object.keys(before) as (keyof typeof before)[]).some(key => Math.abs(before[key] - rect[key]) > 1))
    throw new Error('The published solution moved during preparation; retry the answer.')
  return { snapshot, rect }
}

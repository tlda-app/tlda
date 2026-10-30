/**
 * Turning a solution chapter into a marking surface, for an instructor.
 *
 * This is the wiring between three things that already existed separately: the
 * chapter the app serves, the classroom record of who handed in what, and the
 * pick lists in `solutionMarking.ts`. It adds no surface of its own — a reader
 * who is not an instructor gets the chapter exactly as it has always rendered,
 * and an instructor gets the same chapter with a button on its solution
 * callouts. Picking a student opens their writable answer; the marking panel
 * saves it and offers optional Record (`MarkingSticky.tsx`).
 *
 * Which assignment a chapter belongs to is asked of the record, not parsed out
 * of the path: `bookPageFile` is what setup wrote on the assignment, and a page
 * is homework because an assignment says so and for no other reason. That is
 * the same rule `assignmentForBookPage` follows on the server.
 */
import { useEffect, useRef, useState } from 'react'
import { classroomApi, type ProblemAnswer } from './api'
import { clearOtherStudentAnswers, installSolutionMarking, type MarkableAnswer, type MarkingNavigation } from './solutionMarking'
import type { SvgDocument } from '../loaders/types'
import { appendToken } from '../authToken'
import { presentationRoute } from '../presentationRoute'
import { assignmentForOpenedPage } from './assignmentMatch'
import { PAGES_FROM, STORE_HTTP } from '../activeConfig'
import { enableMarkingSelection, showMarkingStudent } from './markingSelection'
import { legacyMarkingAnswer, legacyMarkingAnswerId } from './markingExercise'
import { CLASSROOM_SESSION_READY, privateCredentials } from './privateTransport'
import { getStickySession, saveSticky } from '../sticky/stickySession'
import type { TLShapePartial } from 'tldraw'

/** One student's answer to one exercise, picked on the solutions chapter. */
export interface ActiveMarkingPair {
  exerciseId: string
  studentId: string
  /** Whose work, as the callout list already says it. A picker row naming a
   *  person by their login is a debug list; this is the name he uses for them. */
  displayName: string
  contentRef: string
  assignmentId: string
  solutionsDocKey: string
  wrapper?: HTMLElement
  /** Split-origin Classroom uses the admitted page's already carried copies. */
  preparedSeed?: TLShapePartial[]
  /** The answer, marked up to be rendered as a document of its own. */
  answerMarkup: string
  navigation?: MarkingNavigation
}

/** The rendered page of one student's handed-in work. */
async function submissionPageUrl(contentRef: string, pagePath?: string | null): Promise<string | null> {
  // THE PROJECT'S CURRENT PAGE WINS OVER THE RECORDED HINT. The hint is
  // written when the submission is uploaded and names the page as the layout
  // was THEN; a later build can place the page at a different path — measured
  // 2026-10-09: the flat `homework-bootstrap.html` hint shadowed the fresh
  // `homework-bootstrap/homework-bootstrap.html` the build had just linked and
  // the record called success, so marking extracted answers from a page two
  // revisions old. Explicit page-info reads the current output index; bare
  // project metadata need not contain a page list. The hint remains for work
  // that carries its own page and has no build record.
  const url = appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(contentRef)}?include=page-info`)
  const response = await fetch(url, { credentials: privateCredentials(url) })
  if (response.ok) {
    const project = await response.json() as { pageInfo?: Array<{ file: string }> }
    const page = project.pageInfo?.[0]?.file
    if (page) return pageUrl(contentRef, page)
  } else if (response.status !== 404 || !pagePath?.trim()) {
    throw new Error(`The submitted document could not be read (HTTP ${response.status}).`)
  }
  if (pagePath?.trim()) {
    return pageUrl(contentRef, pagePath.trim())
  }
  return null
}

function pageUrl(contentRef: string, page: string): string {
  return appendToken(`${STORE_HTTP}/docs/${encodeURIComponent(contentRef)}/${page.split('/').map(encodeURIComponent).join('/')}`)
}

/**
 * One student's cloned answer, still owned by their fetched document so its
 * document-level math definitions remain available when answerMarkup typesets
 * it. Only serialized markup is handed to the chapter; no source node moves.
 */
async function loadAnswer(contentRef: string, exerciseId: string, pagePath?: string | null): Promise<HTMLElement | null> {
  const url = await submissionPageUrl(contentRef, pagePath)
  if (!url) throw new Error('The submitted work has no rendered page yet.')
  const response = await fetch(url, { credentials: privateCredentials(url) })
  if (!response.ok) throw new Error(`The submitted answer page could not be read (HTTP ${response.status}).`)
  const parsed = new DOMParser().parseFromString(await response.text(), 'text/html')
  const answer = parsed.getElementById(`ans-${exerciseId}`) ?? legacyMarkingAnswer(parsed, exerciseId)
  if (!answer) return null
  // Resources in somebody else's document are relative to their page, not ours.
  for (const element of answer.querySelectorAll<HTMLElement>('[src], [href]')) {
    for (const attribute of ['src', 'href']) {
      const value = element.getAttribute(attribute)
      if (!value || value.startsWith('#')) continue
      const resource = new URL(value, new URL(url, window.location.origin))
      const storeOrigin = new URL(STORE_HTTP, window.location.origin).origin
      const privateAssets = `/docs/${encodeURIComponent(contentRef)}/`
      element.setAttribute(attribute, resource.origin === storeOrigin && resource.pathname.startsWith(privateAssets)
        ? appendToken(resource.href)
        : resource.href)
    }
  }
  return answer
}

function answerOrder(answers: ProblemAnswer[]): ProblemAnswer[] {
  return [...answers].sort((a, b) => a.displayName.localeCompare(b.displayName))
}

/**
 * Install marking on every solution chapter this document renders.
 *
 * Returns the pairs currently picked, and owns its own teardown: when the
 * viewer stops being an instructor, or the document changes, the chapter is
 * put back exactly as it was found. A chapter must never be left holding
 * marking chrome.
 */
export function useSolutionChapterMarking(
  document: SvgDocument | null,
  editorMounted: number,
) {
  // Every picked pair, one per exercise at most. Picking replaces that
  // exercise's entry; picking the shown student again removes it.
  const [activePairs, setActivePairs] = useState<ActiveMarkingPair[]>([])
  const [context, setContext] = useState<{ exerciseId: string; navigation: MarkingNavigation } | null>(null)
  const contextRef = useRef<typeof context>(null)
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const retryRef = useRef<() => void>(() => {})
  useEffect(() => {
    if (!document || document.format !== 'html' || !editorMounted) return
    let cancelled = false
    let stop: (() => void) | null = null
    let initializing = false
    let retryAfterInitialize = false
    const removers: Array<() => void> = []

    const installMarking = async () => {
      const identity = await classroomApi.me()
      // ONLY AN INSTRUCTOR MARKS. A student's returned marking is a sticky in
      // their own layer on this same page (`return-sticky` copies it there),
      // so the page offers them nothing extra and no list.
      if (cancelled || identity?.role !== 'instructor') return

      const { assignments } = await classroomApi.assignments(identity.courseId)
      const routedLocation = presentationRoute(window.location.pathname, window.location.search)?.location ?? null
      const assignment = assignmentForOpenedPage(assignments, document, routedLocation || null, PAGES_FROM === 'files')
      // A chapter no assignment claims is an ordinary chapter. No buttons, no
      // fetches, nothing said — he is reading, not marking.
      if (cancelled) return
      if (!assignment) {
        if (new URLSearchParams(window.location.search).get('marking') === '1') {
          throw new Error('This published page does not identify one assignment to mark. No student work was selected.')
        }
        return
      }
      const solutionsDocKey = assignment.solutionsDocKey
      if (!solutionsDocKey?.trim()) {
        throw new Error(`The assignment ${assignment.id} has no solutions document for recording marked work. No student work was selected.`)
      }
      // From here the ✎ lists say which marking is on screen.
      enableMarkingSelection(true)

      let problems: Awaited<ReturnType<typeof classroomApi.problems>> | null = null
      let roster: Array<{ studentId: string; displayName: string }> | null = null

      const answersForExercise = async (exerciseId: string): Promise<MarkableAnswer[]> => {
        problems ??= await classroomApi.problems(assignment.id)
        const legacyId = legacyMarkingAnswerId(exerciseId)
        const matchingProblems = problems.problems.filter(candidate =>
          candidate.problemId === `ans-${exerciseId}` || candidate.problemId === legacyId)
        const candidates = new Map<string, ProblemAnswer>()
        for (const problem of matchingProblems) for (const answer of problem.answers) {
          if (answer.anchor && answer.contentRef) candidates.set(answer.studentId, answer)
        }
        // ONLY THE EXERCISES THEY ACTUALLY ANSWERED. The problems view is
        // roster-driven: every enrolled student appears under every problem,
        // and `anchor` is the per-exercise answered signal — the id when their
        // submission's `answerIds` holds it, null when they handed in nothing
        // or answered something else. An unfiltered entry can never show
        // anything (`loadAnswer` finds no `ans-<id>` and returns null), and the
        // list matches the roll against these entries to say who did NOT
        // answer — so leaving them in would mark the whole class as answered.
        return answerOrder([...candidates.values()]).map(answer => ({
          studentId: answer.studentId,
          displayName: answer.displayName,
          contentRef: answer.contentRef,
          load: () => loadAnswer(answer.contentRef, exerciseId, answer.pagePath),
        }))
      }

      // Each rendered page is its own document inside an iframe, so the buttons
      // are installed per frame rather than once for the shape.
      //
      // Asked repeatedly rather than once, because a frame's document arrives
      // after this effect runs and there is no event here that says when. A
      // single pass finds nothing, installs nothing, and never looks again —
      // which is a race that passes whenever the page happens to be warm and
      // fails whenever it is not. `installSolutionMarking` skips a callout that
      // already carries a button, so running it repeatedly is idempotent.
      //
      // AND IT HAS TO KEEP BEING ASKED, NOT ASKED UNTIL IT ANSWERS ONCE. This
      // ran behind a `WeakSet<Document>` that marked a frame done as soon as a
      // pass installed anything, so whichever callouts happened to be rendered
      // on that pass were the only ones that ever got a button. Measured on the
      // same chapter across three loads: 5 of 13, then 10 of 13, then 1 of 13.
      const install = () => {
        for (const frame of Array.from(window.document.querySelectorAll<HTMLIFrameElement>('iframe'))) {
          const frameDocument = frame.contentDocument
          if (!frameDocument) continue
          if (!frameDocument.querySelector('.callout-solution')) continue
          const result = installSolutionMarking(frameDocument, {
            answersFor: answersForExercise,
            contextControls: true,
            canSelectStudent: saveSticky,
            canAdvance: navigation => contextRef.current?.navigation === navigation && getStickySession().status === 'idle',
            onContext: (exerciseId, navigation) => {
              void (async () => {
                const current = getStickySession()
                if (current.status !== 'idle' && current.marks?.problemId !== `ans-${exerciseId}` && !await saveSticky()) return
                if (!cancelled) {
                  contextRef.current = { exerciseId, navigation }
                  setContext(contextRef.current)
                }
              })()
            },
            // A pick shows saved feedback, or opens writable copies.
            // Recording remains a separate explicit press.
            onPick: (exerciseId, answer) => {
              const problemId = `ans-${exerciseId}`
              showMarkingStudent(problemId, answer.studentId)
            },
            onHide: exerciseId => {
              showMarkingStudent(`ans-${exerciseId}`, null)
              if (contextRef.current?.exerciseId === exerciseId) contextRef.current = null
              setContext(current => current?.exerciseId === exerciseId ? null : current)
            },
            onSelectStudent: studentId => {
              for (const otherFrame of window.document.querySelectorAll<HTMLIFrameElement>('iframe')) {
                const otherDocument = otherFrame.contentDocument
                if (otherDocument && otherDocument !== frameDocument) clearOtherStudentAnswers(otherDocument, studentId)
              }
            },
            // The class roll, so the list can say who did NOT answer this
            // exercise. One fetch for the whole chapter, asked only when he
            // first opens a list. The status endpoint is the same one the
            // gradebook reads — no new API, just the answers matched against
            // the roll.
            rosterFor: async () => {
              if (roster) return roster
              const view = await classroomApi.status(identity.courseId)
              roster = view.rows.map(row => ({ studentId: row.id, displayName: row.displayName }))
              return roster
            },
            onShow: (exerciseId, answer, wrapper, markup, navigation) => {
              setActivePairs(current => {
                // This exercise's own entry, in this frame, is the only one this
                // call speaks for. Dropped first so picking a student changes
                // that pair rather than accumulating them, and so hiding back to
                // "no answer" leaves every other solution's pair alone.
                const others = current.filter(pair =>
                  pair.exerciseId !== exerciseId || pair.wrapper?.ownerDocument !== frameDocument)
                if (!(answer && wrapper && markup)) return others
                return [...others, {
                  exerciseId,
                  studentId: answer.studentId,
                  displayName: answer.displayName,
                  contentRef: answer.contentRef,
                  assignmentId: assignment.id,
                  solutionsDocKey,
                  wrapper,
                  answerMarkup: markup,
                  navigation,
                }]
              })
            },
          })
          // A pass that installed nothing has nothing to undo, so it leaves no
          // remover behind. That bounds these by the number of passes that
          // actually did something, which is bounded by the callouts themselves.
          if (!result.installed) continue
          removers.push(result.remove)
        }
      }
      install()
      const observer = new MutationObserver(install)
      observer.observe(window.document.body, { childList: true, subtree: true })
      const interval = window.setInterval(install, 250)
      stop = () => { observer.disconnect(); window.clearInterval(interval) }
    }
    const initialize = async () => {
      // A session grant retries the initial read without tearing down an
      // already-open marking selection, document or recording.
      if (cancelled || initializing || stop) return
      initializing = true
      setError('')
      setWaiting(true)
      try {
        await installMarking()
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        initializing = false
        if (!cancelled) setWaiting(false)
        if (retryAfterInitialize && !cancelled && !stop) {
          retryAfterInitialize = false
          void initialize()
        }
      }
    }
    const refresh = () => {
      if (initializing) { retryAfterInitialize = true; return }
      void initialize()
    }
    retryRef.current = refresh
    refresh()
    window.addEventListener(CLASSROOM_SESSION_READY, refresh)

    return () => {
      cancelled = true
      retryRef.current = () => {}
      window.removeEventListener(CLASSROOM_SESSION_READY, refresh)
      setActivePairs([])
      contextRef.current = null
      setContext(null)
      stop?.()
      for (const remove of removers) remove()
      enableMarkingSelection(false)
    }
  }, [document, editorMounted])
  return { pairs: activePairs, context, error, waiting, retry: () => retryRef.current() }
}

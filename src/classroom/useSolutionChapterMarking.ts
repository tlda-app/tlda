/**
 * Turning a solution chapter into a marking surface, for an instructor.
 *
 * This is the wiring between three things that already existed separately: the
 * chapter the app serves, the classroom record of who handed in what, and the
 * pick lists in `solutionMarking.ts`. It adds no surface of its own — a reader
 * who is not an instructor gets the chapter exactly as it has always rendered,
 * and an instructor gets the same chapter with a button on its solution
 * callouts.
 *
 * Which assignment a chapter belongs to is asked of the record, not parsed out
 * of the path: `bookPageFile` is what setup wrote on the assignment, and a page
 * is homework because an assignment says so and for no other reason. That is
 * the same rule `assignmentForBookPage` follows on the server.
 */
import { useEffect, useState } from 'react'
import { classroomApi, type Assignment, type ProblemAnswer } from './api'
import { clearOtherStudentAnswers, installSolutionMarking, type MarkableAnswer } from './solutionMarking'
import type { SvgDocument } from '../loaders/types'
import { appendToken } from '../authToken'
import { presentationRoute } from '../presentationRoute'
import { assignmentForOpenedPage } from './assignmentMatch'
import { STORE_HTTP } from '../activeConfig'

/** One student's answer to one exercise, open on the solutions chapter. */
export interface ActiveMarkingPair {
  exerciseId: string
  studentId: string
  /** Whose work, as the callout list already says it. A picker row naming a
   *  person by their login is a debug list; this is the name he uses for them. */
  displayName: string
  contentRef: string
  assignmentId: string
  viewerRole: 'instructor' | 'student'
  wrapper: HTMLElement
  /** The answer, marked up to be rendered as a document of its own. */
  answerMarkup: string
  /** A person chose this answer from the list, rather than it being opened for them. */
  picked?: boolean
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
  const response = await fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(contentRef)}?include=page-info`))
  if (response.ok) {
    const project = await response.json() as { pageInfo?: Array<{ file: string }> }
    const page = project.pageInfo?.[0]?.file
    if (page) return pageUrl(contentRef, page)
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
 * One student's answer element, brought into the chapter's document.
 *
 * `importNode` rather than moving it: the answer belongs to a document this one
 * fetched, and adopting the node would empty the source document if it is ever
 * reused. A copy here is not the duplication the chapter avoids — the chapter's
 * own solution is still moved, never cloned; this is somebody else's page.
 */
async function loadAnswer(contentRef: string, exerciseId: string, into: Document, pagePath?: string | null): Promise<HTMLElement | null> {
  const url = await submissionPageUrl(contentRef, pagePath)
  if (!url) return null
  const response = await fetch(url)
  if (!response.ok) return null
  const parsed = new DOMParser().parseFromString(await response.text(), 'text/html')
  const answer = parsed.getElementById(`ans-${exerciseId}`)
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
  return into.importNode(answer, true) as HTMLElement
}

function answerOrder(answers: ProblemAnswer[]): ProblemAnswer[] {
  return [...answers].sort((a, b) => a.displayName.localeCompare(b.displayName))
}

/**
 * Install marking on every solution chapter this document renders.
 *
 * Returns nothing and owns its own teardown: when the viewer stops being an
 * instructor, or the document changes, the chapter is put back exactly as it
 * was found. A chapter must never be left holding marking chrome.
 */
export function useSolutionChapterMarking(document: SvgDocument | null, editorMounted: number) {
  // EVERY OPEN PAIR, not only the one he is marking.
  //
  // The gradebook link opens one student on every solution in the chapter, so a
  // single pair meant he got seven paired solutions and one answer beside them.
  // Reading and marking are different things: he reads all of their work down
  // the margin, and marks the one he last picked. The order is that rule —
  // the most recent arrival is the marked one.
  const [activePairs, setActivePairs] = useState<ActiveMarkingPair[]>([])
  useEffect(() => {
    if (!document || document.format !== 'html' || !editorMounted) return
    let cancelled = false
    let stop: (() => void) | null = null
    const removers: Array<() => void> = []

    void (async () => {
      const identity = await classroomApi.me().catch(() => null)
      if (cancelled || !identity) return

      const { assignments } = await classroomApi.assignments(identity.courseId).catch(() => ({ assignments: [] as Assignment[] }))
      const routedLocation = presentationRoute(window.location.pathname, window.location.search)?.location ?? null
      const assignment = assignmentForOpenedPage(assignments, document, routedLocation || null)
      // A chapter no assignment claims is an ordinary chapter. No buttons, no
      // fetches, nothing said — he is reading, not marking.
      if (cancelled || !assignment) return

      let problems: Awaited<ReturnType<typeof classroomApi.problems>> | null = null
      let roster: Array<{ studentId: string; displayName: string }> | null = null
      const ownSubmission = identity.role === 'student'
        ? await classroomApi.mySubmission(assignment.id).catch(() => null)
        : null
      if (identity.role === 'student' && ownSubmission?.gradingStatus !== 'returned') return
      let arrivalStudentId = identity.role === 'instructor'
        ? new URLSearchParams(window.location.search).get('markingStudent')
        : null

      // One factory per frame, so an answer is imported into the document that
      // actually holds the solution it will sit beside. Built per frame rather
      // than looked up inside `load`, because "which document is this" is known
      // at install time and guessing it later is how the wrong page gets edited.
      const answersForFrame = (frameDocument: Document) => async (exerciseId: string): Promise<MarkableAnswer[]> => {
        if (identity.role === 'student') {
          if (!ownSubmission) return []
          // ONLY THE EXERCISES THEY ACTUALLY ANSWERED.
          //
          // Their submission is one document covering the whole assignment, so
          // this branch used to hand back the same entry for every exercise in
          // the chapter — including ones they left blank. The list then offered
          // their name and picking it showed nothing, because `loadAnswer`
          // finds no `ans-<id>` in their page and returns null.
          //
          // `answerIds` is what the submission was inspected to contain when
          // they handed it in. ABSENT IS NOT EMPTY: a submission recorded
          // before that field existed carries no list, and filtering on it
          // would hide every answer they wrote, so an absent list filters
          // nothing.
          if (ownSubmission.answerIds && !ownSubmission.answerIds.includes(`ans-${exerciseId}`)) return []
          return [{
            studentId: identity.studentId,
            displayName: identity.displayName ?? identity.preferredName,
            contentRef: ownSubmission.contentRef,
            load: () => loadAnswer(ownSubmission.contentRef, exerciseId, frameDocument, ownSubmission.pagePath),
          }]
        }
        problems ??= await classroomApi.problems(assignment.id)
        const problem = problems.problems.find(candidate => candidate.problemId === `ans-${exerciseId}`)
        if (!problem) return []
        // ONLY THE EXERCISES THEY ACTUALLY ANSWERED, same rule as the student
        // branch above. The problems view is roster-driven: every enrolled
        // student appears under every problem, and `anchor` is the per-exercise
        // answered signal — the id when their submission's `answerIds` holds
        // it, null when they handed in nothing or answered something else. An
        // unfiltered entry can never show anything (`loadAnswer` finds no
        // `ans-<id>` and returns null), and the list matches the roll against
        // these entries to say who did NOT answer — so leaving them in would
        // mark the whole class as answered.
        return answerOrder(problem.answers.filter(answer => answer.anchor && answer.contentRef)).map(answer => ({
          studentId: answer.studentId,
          displayName: answer.displayName,
          contentRef: answer.contentRef,
          load: () => loadAnswer(answer.contentRef, exerciseId, frameDocument, answer.pagePath),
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
      // At 1 of 13 twelve exercises cannot be marked at all, and reloading
      // returns a different arbitrary number, which is what made it read as
      // somebody mis-looking rather than as a defect.
      //
      // Removing that gate costs one `querySelectorAll` per frame per tick. It
      // does not cost a new poll: the 250ms interval below runs either way, and
      // the gate only skipped the work inside it.
      const install = () => {
        for (const frame of Array.from(window.document.querySelectorAll<HTMLIFrameElement>('iframe'))) {
          const frameDocument = frame.contentDocument
          if (!frameDocument) continue
          if (!frameDocument.querySelector('.callout-solution')) continue
          if (identity.role === 'student') {
            for (const toggle of frameDocument.querySelectorAll('.tlda-own-work-toggle')) toggle.remove()
          }
          const result = installSolutionMarking(frameDocument, {
            answersFor: answersForFrame(frameDocument),
            // Which student the gradebook link named, if it came from one. An
            // instructor clicked a particular person's cell; landing him at
            // "no student's answer" throws that away and makes him pick again
            // the one he already said he was going to.
            //
            // A STUDENT OPENS THEIR OWN WORK. NOTHING OPENS IT FOR THEM.
            //
            // This arm used to be `identity.studentId`, which put a student's
            // marked homework on screen the moment they arrived. Skip, looking
            // at it: *"it shouldnt autoopen shit"*, and the reason, which is
            // the part that governs cases nobody has enumerated yet —
            //
            //   "suppose a student wants to look at shit and is like,
            //    embarqssed. like dont make that decision for the, bro"
            //
            // They may be in class with someone beside them. Opening their
            // feedback for them takes that decision away, and it is not ours to
            // take. The same rule read from his side of the room: he teaches
            // from a solution in class, and opening one must not drag a
            // student's homework onto the screen beside it.
            //
            // So a solution opens on its own, and an answer opens because
            // somebody asked. `collapsedLabel` below is what says there is
            // something there to ask for — it indicates and does not open,
            // which is the whole of the affordance.
            //
            // It was also expensive: auto-opening paired every solution on
            // arrival, and thirteen pairs is thirteen panes and thirteen
            // editors — measured at about two minutes before a mark appeared.
            // Mounting nothing removes that cost rather than optimising it.
            //
            // Skip, on what that leaves: *"to realize this i guess you can only
            // show one answer at once and that is fine"*. So one-at-a-time is
            // not a limitation this accepts, it is the state that obtains once
            // nothing opens unasked — the thirteen were an artifact of opening
            // thirteen things nobody asked for.
            openAt: arrivalStudentId,
            onSelectStudent: studentId => {
              // A later frame must not reopen the student named by arrival.
              arrivalStudentId = null
              for (const otherFrame of window.document.querySelectorAll<HTMLIFrameElement>('iframe')) {
                const otherDocument = otherFrame.contentDocument
                if (otherDocument && otherDocument !== frameDocument) clearOtherStudentAnswers(otherDocument, studentId)
              }
            },
            // And if they hide back to the collapsed position, it still must
            // not tell them their own marked homework does not exist.
            collapsedLabel: identity.role === 'student' ? 'marked' : undefined,
            // The class roll, so the list can say who did NOT answer this
            // exercise. One fetch for the whole chapter, asked only when he
            // first opens a list; a student gets no roll because they see only
            // their own work. The status endpoint is the same one the gradebook
            // reads — no new API, just the answers matched against the roll.
            rosterFor: identity.role === 'instructor'
              ? async () => {
                roster ??= await classroomApi.status(identity.courseId)
                  .then(view => view.rows.map(row => ({ studentId: row.id, displayName: row.displayName })))
                  .catch(() => [])
                return roster
              }
              : undefined,
            onShow: (exerciseId, answer, wrapper, markup, picked) => {
              setActivePairs(current => {
                // This exercise's own entry, in this frame, is the only one this
                // call speaks for. Dropped first so picking a student changes
                // that pair rather than accumulating them, and so hiding back to
                // "no answer" leaves every other solution's pair alone.
                const others = current.filter(pair =>
                  pair.exerciseId !== exerciseId || pair.wrapper.ownerDocument !== frameDocument)
                if (!(answer && wrapper && markup)) return others
                return [...others, {
                  exerciseId,
                  studentId: answer.studentId,
                  displayName: answer.displayName,
                  contentRef: answer.contentRef,
                  assignmentId: assignment.id,
                  viewerRole: identity.role,
                  wrapper,
                  answerMarkup: markup,
                  picked,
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
    })()

    return () => {
      cancelled = true
      setActivePairs([])
      stop?.()
      for (const remove of removers) remove()
    }
  }, [document, editorMounted])
  return activePairs
}

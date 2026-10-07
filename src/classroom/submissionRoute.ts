/**
 * Whether a `?project=` name is a student submission rather than a document.
 *
 * The submit path builds a submission's content ref as
 * `submission-${assignmentId}-${studentId}` (server/routes/classroom.mjs) and
 * registers a project under that same name — so a submission resolves as a
 * project, with a build record, pages, and a build-failure screen. Opening one
 * as a document is the wrong path Skip had deleted on 2026-10-06, grading
 * night: "can we just not have... the wrong path, the wrong page? The thing
 * that confuses agents... that makes agents send me to a fucking page I don't
 * wanna be on." The gradebook cell into the solution chapter pane is the only
 * submission entry; this predicate is what the document route refuses.
 *
 * The prefix is the whole rule, and it is the codebase's own convention —
 * `SvgDocument` keys its "Copy live submission" control on the same prefix —
 * because the project record carries no marker saying it is a submission.
 * Both halves of the ref may contain `-`, so no parse past the prefix can
 * recover the split (classroom-store.mjs says the same of its own reads).
 */
export function isSubmissionRef(projectName: string): boolean {
  return projectName.startsWith('submission-')
}

import { createHash } from 'node:crypto'

/**
 * General document read permission does not confer export. Capture is admitted to the
 * submission's own student and to an instructor of the submission's course.
 */
export function privatePageCapturePolicy({ store, principal, parentOrigins, documentKey, file, resolvedFile, bytes, pages }) {
  if (!parentOrigins.length) return null
  const owner = store.submissionDocumentOwner(documentKey)
  if (!owner) return null
  const ownsSubmission = principal?.role === 'student' && owner.studentId === principal.studentId && owner.courseId === principal.courseId
  const instructs = store.isInstructorOf(principal, owner.courseId)
  if (!ownsSubmission && !instructs) return null
  // An instructor also reads a submission that is marked but not yet returned.
  const submission = store.getSubmission(owner.assignmentId, owner.studentId, { includeDrafts: instructs })
  const assignment = store.getAssignment(owner.assignmentId)
  if (!assignment || assignment.courseId !== owner.courseId || submission?.contentRef !== documentKey) return null
  if (!Array.isArray(pages) || !pages.some(page => page.file === file) || !file.endsWith('.html')) return null
  const native = pages.find(page => page.file === resolvedFile)
  return { parentOrigins, identity: { documentKey, file, resolvedFile,
    pageSha256: createHash('sha256').update(bytes).digest('hex'), build: native?.build ?? null } }
}

import { createHash } from 'node:crypto'

/** General document read permission does not confer own-assignment export. */
export function privatePageCapturePolicy({ store, principal, parentOrigins, documentKey, file, resolvedFile, bytes, pages }) {
  if (!parentOrigins.length || principal?.role !== 'student') return null
  const owner = store.submissionDocumentOwner(documentKey)
  if (!owner || owner.studentId !== principal.studentId || owner.courseId !== principal.courseId) return null
  const submission = store.getSubmission(owner.assignmentId, principal.studentId)
  const assignment = store.getAssignment(owner.assignmentId)
  if (!assignment || assignment.courseId !== principal.courseId || submission?.contentRef !== documentKey) return null
  if (!Array.isArray(pages) || !pages.some(page => page.file === file) || !file.endsWith('.html')) return null
  const native = pages.find(page => page.file === resolvedFile)
  return { parentOrigins, identity: { documentKey, file, resolvedFile,
    pageSha256: createHash('sha256').update(bytes).digest('hex'), build: native?.build ?? null } }
}

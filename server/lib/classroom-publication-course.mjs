import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Read only the deployment-owned installed publication, never a reader claim. */
export function publicationCourseDeclaration(manifestPath, documentKey) {
  const denied = reason => ({ courseId: null, reason })
  if (!manifestPath) return denied('No installed publication manifest is configured')
  let manifest
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) }
  catch (error) { return denied(`Installed publication manifest could not be read: ${error.message}`) }
  const documents = manifest?.documents
  if (!documents || typeof documents !== 'object' || Array.isArray(documents)) return denied('Installed publication has no document records')
  const entries = Object.entries(documents)
  if (entries.length !== 1) return denied(`Installed publication must name exactly one document; found ${entries.length}`)
  const [name, record] = entries[0]
  if (name !== documentKey) return denied('Installed publication does not declare this document')
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.name !== name) return denied('Installed publication document identity is invalid')
  const courseId = record.classroomCourseId
  if (typeof courseId !== 'string' || !courseId.trim() || courseId !== courseId.trim()) return denied('Installed publication document has no valid classroomCourseId')
  return { courseId, reason: null }
}

/** Common rooms alone may supplement real stored associations with this record. */
export function classroomCommonRoomCourse(store, documentKey, manifestPath) {
  if (manifestPath && !isAbsolute(manifestPath)) throw new Error('Publication manifest path must be absolute')
  const declaration = publicationCourseDeclaration(manifestPath, documentKey)
  const submission = store.submissionDocumentOwner(documentKey)
  const courses = new Set([
    ...(submission ? [submission.courseId] : []),
    ...store.assignmentsForSolutionBearingDoc(documentKey).map(row => row.courseId),
    ...store.assignmentsForHandoutDoc(documentKey).map(row => row.courseId),
  ])
  if (courses.size > 1) return { courseId: null, declared: false, reason: 'Stored document associations name multiple courses' }
  const declared = !!declaration.courseId && !!store.getCourse(declaration.courseId)
  if (declared && courses.size && !courses.has(declaration.courseId)) {
    return { courseId: null, declared: false, reason: 'Installed publication course conflicts with the stored document association' }
  }
  const courseId = declared ? declaration.courseId : courses.size === 1 ? [...courses][0] : null
  return { courseId, declared, reason: courseId ? null : declaration.courseId
    ? 'Installed publication declares a course that does not exist' : declaration.reason }
}

/** Preview replacement must not reassign the room history its document retains. */
export function assertPreviewCourseDeclarationsUnchanged(staticDir, incoming) {
  assertPublicationCourseDeclarationsUnchanged(join(staticDir, 'manifest.json'), join(incoming, 'manifest.json'))
}

/** A new configured file cannot reinterpret the old file's retained rooms. */
export function assertPublicationCourseDeclarationsUnchanged(currentPath, incomingPath) {
  const read = path => {
    if (!path) return null
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  const current = read(currentPath)
  if (!current) return
  const declarations = Object.entries(current.documents || {}).filter(([, record]) => record?.classroomCourseId != null)
  if (!declarations.length) return
  const next = read(incomingPath)
  for (const [name, record] of declarations) {
    const courseId = record.classroomCourseId
    const candidate = next?.documents?.[name]?.classroomCourseId
    if (typeof courseId !== 'string' || !courseId.trim() || candidate !== courseId) {
      throw new Error(`Preview document ${name} retains course ${JSON.stringify(courseId)}; incoming course is ${JSON.stringify(candidate) ?? '(removed)'}. Nothing was replaced.`)
    }
  }
}

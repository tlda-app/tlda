/** The reader's own credential: its URL wins, then its course-scoped storage. */
export function readClassroomTokenFrom(search, courseId, getStored) {
  const fromUrl = new URLSearchParams(search).get('classroomToken')
  if (fromUrl) return fromUrl
  try { return getStored(`tlda-classroom-token:${courseId}`) } catch { return null }
}

'use strict'

/** The same held credential mints the existing short-lived one-use device link. */
async function returnToClassroom({ server, assignmentId, classroomToken, fetchImpl = globalThis.fetch, open }) {
  const me = await fetchImpl(new URL('/api/classroom/me', server), { headers: { 'x-tlda-student-token': classroomToken } })
  const identity = await me.json().catch(() => ({}))
  if (!me.ok || identity.role !== 'student' || !identity.courseId) throw new Error('The existing Classroom credential did not identify a student. No new registration was made.')
  const returnPath = `/?assignment=${encodeURIComponent(assignmentId)}`
  const response = await fetchImpl(new URL(`/api/classroom/courses/${encodeURIComponent(identity.courseId)}/device-transfer`, server), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tlda-student-token': classroomToken }, body: JSON.stringify({ returnPath }),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || !result.transferUrl) throw new Error(result.error || `Classroom return was refused (HTTP ${response.status}).`)
  const destination = new URL(result.transferUrl)
  if (destination.protocol !== 'https:' || destination.username || destination.password || destination.searchParams.has('classroomToken')
    || destination.searchParams.has('name') || destination.searchParams.get('course') !== identity.courseId || !destination.searchParams.get('transfer'))
    throw new Error('Classroom returned no safe one-use reader link.')
  if (!await open(destination.href)) throw new Error('The Classroom link could not be opened. Your existing credential is still in Positron.')
}

module.exports = { returnToClassroom }

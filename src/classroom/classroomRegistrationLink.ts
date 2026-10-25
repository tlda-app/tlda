/** The configured published course receives no classroom credential. */
export function classroomRegistrationHref(currentHref: string, project: string, enrollmentToken: string, publishedCourseUrl?: string): string {
  if (publishedCourseUrl) return new URL(publishedCourseUrl).href
  const next = new URL(currentHref)
  next.searchParams.delete('workspace')
  next.searchParams.set('project', project)
  next.searchParams.set('classroomToken', enrollmentToken)
  return next.toString()
}

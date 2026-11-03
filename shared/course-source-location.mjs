import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'

/** Compare checkouts on their owning machine, including existing path aliases. */
export async function courseSourceLocation(sourceDir, courseDir) {
  if (!isAbsolute(sourceDir || '') || !isAbsolute(courseDir || '')) {
    throw new Error('Course location requires both linked checkout directories')
  }
  const [resolvedSourceDir, resolvedCourseDir] = await Promise.all([realpath(sourceDir), realpath(courseDir)])
  const child = relative(resolvedCourseDir, resolvedSourceDir)
  return { sourceDir, courseDir, resolvedSourceDir, resolvedCourseDir,
    insideCourse: child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)),
    observedAt: new Date().toISOString() }
}

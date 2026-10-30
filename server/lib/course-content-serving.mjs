import { readProject } from './project-store.mjs'
import { privateClassroomDocs as createPrivateDocs } from './private-classroom-docs.mjs'

export function restrictCourseContent(app, { serveCourseContent, store, projectsDir }) {
  if (serveCourseContent) return
  app.use(['/static', '/publication'], (_req, res) => res.status(404).json({ error: 'Not found' }))
  app.use('/docs', privateClassroomDocs({ store, projectsDir }))
}

export function privateClassroomDocs(options) {
  return createPrivateDocs({ readProject, ...options })
}

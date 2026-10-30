import { readFileSync, existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { resolveContainedPath } from './path-containment.mjs'
import { projectRevisionStatus } from './project-revision-status.mjs'

/** Existing files, read in place. No project registration or source lifecycle. */
export function classroomFiles({ filesRoot, roomsRoot, store }) {
  for (const [key, value] of Object.entries({ filesRoot, roomsRoot })) {
    if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${key} must be an explicit absolute storage directory`)
  }
  const documentName = name => {
    if (typeof name !== 'string' || !name || /[/\\\0]/.test(name) || name === '.' || name === '..') throw new Error('Invalid document name')
    return name
  }
  const projectDir = name => resolveContainedPath(filesRoot, documentName(name))
  const roomDirectory = room => resolveContainedPath(roomsRoot, documentName(String(room).replace(/^doc-/, '')))
  const readJson = (filename, missing = null) => {
    try { return JSON.parse(readFileSync(filename, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return missing; throw error }
  }
  const knownDocument = name => !!store.submissionDocumentOwner(name)
    || store.assignmentsForHandoutDoc(name).length > 0
    || store.assignmentsForSolutionBearingDoc(name).some(assignment => assignment.solutionsDocKey === name)
  const readProject = name => {
    documentName(name)
    if (!knownDocument(name)) return null
    const received = store.submissionArtifact(name)
    if (received) return { name, title: received.title || name, format: 'html', buildStatus: 'success', received: true }
    return readJson(join(projectDir(name), 'project.json'))
  }
  const readPages = name => {
    const received = store.submissionArtifact(name)
    if (received) return [{ file: received.pagePath, width: 1041, height: 1000, format: 'html', title: received.title || name }]
    return readJson(join(projectDir(name), 'output', 'page-info.json'), [])
  }
  const submissionBuild = name => {
    const project = readProject(name)
    if (!project) return { buildStatus: 'missing', buildAt: null }
    const journal = readJson(join(projectDir(name), '.source-lifecycle', 'operations.json'), {})
    const rows = Object.values(journal.revisionLifecycle || {}).filter(row => row?.project === name)
    const status = projectRevisionStatus(rows)
    return { buildStatus: status.status, buildAt: project.lastBuildSuccess || project.lastBuild || null }
  }
  return { filesRoot, roomsRoot, documentName, projectDir, roomDirectory, knownDocument, readProject, readPages,
    sourceDir: name => join(projectDir(name), 'source'), submissionBuild,
    hasToc: name => existsSync(join(projectDir(name), 'output', 'toc.json')) }
}

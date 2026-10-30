// The writing server supplies its existing source/build operations explicitly.
// Classroom's standalone entry imports classroom-api.mjs instead.
import { ClassroomStore } from '../lib/classroom-store.mjs'
import { createClassroomRouter as createRouter } from './classroom-api.mjs'
import { readProject, projectDir, liveProjectDir, sourceDir, sourceLifecycleStore } from '../lib/project-store.mjs'
import { createClassroomSubmissionFiles } from '../lib/classroom-submission-files.mjs'
import { projectRevisionStatus } from '../lib/source-lifecycle.mjs'
import { rerunFailedRevision } from '../lib/build-dispatch.mjs'
import { deriveClassroomHandout, frozenClassroomTemplate, remoteFrozenClassroomTemplate } from '../lib/classroom-handout.mjs'

export * from './classroom-api.mjs'

export async function classroomTemplateVersion(templateDocKey, { loadProject = readProject, loadLifecycle = sourceLifecycleStore } = {}) {
  const project = await loadProject(templateDocKey)
  if (!project) throw new Error('template document not found')
  const status = projectRevisionStatus((await loadLifecycle(templateDocKey)).listRevisionLifecycles(templateDocKey))
  if (status.status !== 'success') {
    const unit = status.phase ? status[status.phase] : status.build
    throw new Error(`template document build is not ready: ${templateDocKey} revision ${String(status.sourceRevision || 'unknown').slice(0, 12)} is ${status.status}`
      + `${status.phase ? ` in its ${status.phase} phase` : ''}, ${status.phase || 'build'} state ${unit?.state || 'unknown'}${unit?.updatedAt ? ` since ${unit.updatedAt}` : ''}`)
  }
  // A shadow snapshot is a different commit and has no build-tree trailer.
  // Freeze the successful lifecycle revision whose immutable commit names the
  // full tree used for this build, rather than its version-history projection.
  if (!status.sourceRevision) throw new Error('template document has no source revision to freeze against')
  return status.sourceRevision
}

/**
 * The template's source at the exact revision that was frozen.
 *
 * The version is a coordinate, not a fingerprint: it names which revision the
 * students started from, so a handout edited after the freeze is still compared
 * against what they were given. Reading current source here would report the
 * instructor's later edit as the student's mistake.
 *
 * This was once a sha256 over hashSourceFiles(), which can detect that the
 * handout moved but cannot say what it was. If you are weighing "detect the
 * change" against "fetch the change" again, the project already answered it:
 * AGENTS.md puts `eiv-paper@0b77278` beside npm's `pkg@1.2.3` and concludes
 * that a version is a coordinate on a thing you already named. A checksum is
 * not that, whatever it is called. Fetch the change.
 */
export async function classroomTemplateSource(templateDocKey, templateVersion, templateFile = null) {
  if (!templateFile) throw new Error(`${templateDocKey}: frozen revision ${templateVersion} names no student template file`)
  return frozenClassroomTemplate(templateDocKey, templateVersion, templateFile)
}

async function submissionBuild(contentRef) {
  const project = await readProject(contentRef)
  if (!project) return { buildStatus: 'missing', buildAt: null }
  const lifecycle = projectRevisionStatus((await sourceLifecycleStore(contentRef, { existingProject: project })).listRevisionLifecycles(contentRef))
  return { buildStatus: lifecycle.status, buildAt: project.lastBuildSuccess || project.lastBuild || null }
}

export function createClassroomRouter(options = {}) {
  const {
    store = new ClassroomStore(),
    submissionFiles = createClassroomSubmissionFiles(liveProjectDir),
    resolveTemplateVersion = classroomTemplateVersion,
    readIssuedTemplate = remoteFrozenClassroomTemplate,
    deriveHandout = deriveClassroomHandout,
    resolveSubmissionBuild = submissionBuild,
    rerunFailedBuild = rerunFailedRevision,
    ...rest
  } = options
  return createRouter({ store, submissionFiles, projectDir, sourceDir, readProject,
    resolveTemplateVersion, readIssuedTemplate, deriveHandout, resolveSubmissionBuild, rerunFailedBuild, ...rest })
}

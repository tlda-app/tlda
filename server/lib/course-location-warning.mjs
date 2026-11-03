import { Worker } from 'node:worker_threads'
import { readDocumentManifest } from './document-manifest.mjs'
import { resolveContainedPath } from './path-containment.mjs'

// Use the same one-shot worker pattern as the book linker. Parsing retained
// HTML must not block the server's voice, source or fleet event loop.
export function hasCourseExerciseCallouts(files) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./course-location-warning-worker.mjs', import.meta.url), { workerData: files })
    let response = null
    let failure = null
    worker.on('message', message => { response = message })
    worker.on('error', error => { failure = error })
    worker.on('exit', code => {
      if (failure) { reject(failure); return }
      if (code !== 0 || !response) {
        reject(new Error(`Course exercise scan exited ${code} without a completed report`))
        return
      }
      if (response.error) reject(response.error)
      else resolve(response.hasExercise)
    })
  })
}

/** A diagnostic on the existing build card; no source, membership or build writes. */
export async function courseLocationWarnings({ project, primaryBook, outputRoot, checkLocation }) {
  if (!primaryBook || project === primaryBook) return []
  const manifest = readDocumentManifest(outputRoot)
  if (!manifest) return []
  const location = await checkLocation(project, primaryBook)
  // No comparable machine-local bindings means unknown, never "outside".
  if (!location || location.insideCourse !== false) return []
  let teachingKind = manifest.document.format === 'slides' || manifest.view.kind === 'slides' ? 'deck' : null
  if (!teachingKind) {
    const files = [...new Set(manifest.pages.map(page => page.file).filter(file => /\.html?$/i.test(file)))]
      .map(file => resolveContainedPath(outputRoot, file))
    if (files.length && await hasCourseExerciseCallouts(files)) teachingKind = 'exercise callouts'
  }
  if (!teachingKind) return []
  return [{ category: 'course', file: manifest.source.root || null, line: null,
    message: `${project}: ${teachingKind} outside the course tree. Checkout: ${location.sourceDir}. `
      + `Course ${primaryBook}: ${location.courseDir}. Observed ${location.observedAt}.` }]
}

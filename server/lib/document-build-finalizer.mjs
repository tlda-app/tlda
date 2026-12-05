import { outputDir } from './project-store.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'

export async function finalizeDocumentBuild(name, result, reporter) {
  if (!result?.manifest) throw new Error(`Document builder for ${name} returned no manifest`)
  if (!reporter) throw new Error('Document build finalizer requires a reporter')
  const manifest = writeDocumentManifest(outputDir(name), result.manifest)
  const builtAt = new Date().toISOString()
  await reporter.updateProject(name, {
    sourceFormat: manifest.source.format,
    renderer: manifest.source.renderer,
    documentFormat: manifest.document.format,
    // Only the quarto adapter returns this, and only for decks: which of
    // quarto's two outputs the build produced. Absent everywhere else, and a
    // chapter build must not clear a stored value it did not produce.
    ...(result.renderedFormat ? { renderedFormat: result.renderedFormat } : {}),
    // A failed adapter result still publishes what serves, but is never recorded
    // as a success, even before the worker fails the row.
    buildStatus: result.ok === false ? 'error' : (result.buildStatus || 'success'),
    pages: manifest.pages.length,
    pageFiles: manifest.pages.map(page => page.file),
    lastBuild: builtAt,
    ...(result.recordLastBuildSuccess && { lastBuildSuccess: builtAt }),
    ...(result.targets && { targets: result.targets }),
    // The TeX documents built beside this one (other-documents.mjs).
    ...(result.otherTexTargets && { otherTexTargets: result.otherTexTargets }),
  })
  reporter.broadcastSignal(`doc-${name}`, 'signal:reload', { pages: manifest.pages.length, timestamp: Date.parse(builtAt) })
  return manifest
}

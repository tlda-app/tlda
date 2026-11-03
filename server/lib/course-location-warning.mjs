import { readFile } from 'node:fs/promises'
import { parse } from 'parse5'
import { readDocumentManifest } from './document-manifest.mjs'
import { resolveContainedPath } from './path-containment.mjs'

function containsExercise(node) {
  const pending = [node]
  while (pending.length) {
    const current = pending.pop()
    const classes = current.attrs?.find(attribute => attribute.name === 'class')?.value.split(/\s+/) || []
    if (classes.includes('callout-exercise')) return true
    for (const child of current.childNodes || []) pending.push(child)
    if (current.content) pending.push(current.content)
  }
  return false
}

/** A diagnostic on the existing build card; no source, membership or build writes. */
export async function courseLocationWarnings({ project, primaryBook, outputRoot, checkLocation }) {
  if (!primaryBook || project === primaryBook) return []
  const manifest = readDocumentManifest(outputRoot)
  if (!manifest) return []
  let teachingKind = manifest.document.format === 'slides' || manifest.view.kind === 'slides' ? 'deck' : null
  if (!teachingKind) {
    for (const file of new Set(manifest.pages.map(page => page.file).filter(file => /\.html?$/i.test(file)))) {
      const html = await readFile(resolveContainedPath(outputRoot, file), 'utf8')
      if (containsExercise(parse(html))) { teachingKind = 'exercise callouts'; break }
    }
  }
  if (!teachingKind) return []
  const location = await checkLocation(project, primaryBook)
  // No comparable machine-local bindings means unknown, never "outside".
  if (!location || location.insideCourse !== false) return []
  return [{ category: 'course', file: manifest.source.root || null, line: null,
    message: `${project}: ${teachingKind} outside the course tree. Checkout: ${location.sourceDir}. `
      + `Course ${primaryBook}: ${location.courseDir}. Observed ${location.observedAt}.` }]
}

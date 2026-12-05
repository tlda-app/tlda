import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeDocumentRoots } from '../../shared/document-roots.mjs'

// A Beamer deck is a TeX root whose own source declares the Beamer class. It
// is decided per root, from source, before the build: the build's
// slides-or-paged label comes from the adapter it ran with, so a label read
// back from an earlier build could never be the first to say "slides".
//
// A class built on Beamer (a wrapper `.cls` that loads it) is not recognised;
// such a root builds as a paper.
const BEAMER_CLASS = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{\s*beamer\s*\}/

export function declaresBeamer(text) {
  // A `%` starts a comment unless it is escaped.
  const uncommented = String(text).split('\n').map(line => line.replace(/(^|[^\\])%.*$/, '$1')).join('\n')
  return BEAMER_CLASS.test(uncommented)
}

/**
 * The project's TeX roots whose source declares Beamer. `sourceRoot()` names
 * the directory they are read from; it is asked only when there is a TeX root.
 */
export function beamerRoots(project, sourceRoot) {
  const found = new Set()
  for (const root of normalizeDocumentRoots(project?.documentRoots)) {
    if (root.format !== 'svg') continue
    const file = join(sourceRoot(), root.path)
    // A root not yet on disk is not a deck; its build reports the missing file.
    if (existsSync(file) && declaresBeamer(readFileSync(file, 'utf8'))) found.add(root.path)
  }
  return found
}

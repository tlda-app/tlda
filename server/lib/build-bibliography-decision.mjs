import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Return why the bibliography tool must run after a LaTeX pass, or null when
 * the cached bibliography is current. Biblatex's rerun warning is authoritative:
 * it can be present even when a cached .bbl keeps every citation defined.
 *
 * A cached .bbl is also stale when the bibliography inputs it was made from
 * changed: an edit to an existing entry (a year, a title) leaves every citation
 * defined and asks for no rerun, yet the .bbl still prints the old entry.
 */
export function bibliographyRunReason({ hasBbl, logText, inputsChanged = false }) {
  if (!hasBbl) return 'missing-bbl'
  if (logText.includes('Citation') && logText.includes('undefined')) {
    return 'undefined-citations'
  }
  if (/Please\s+\(re\)run\s+Biber\b/i.test(logText)) {
    return 'biber-rerun-requested'
  }
  if (inputsChanged) return 'bibliography-inputs-changed'
  return null
}

/**
 * The bibliography inputs a LaTeX pass names, each with the SHA-256 of the
 * file the bibliography tool would read, or null where no such file is in
 * the search directories (a distribution style such as plain.bst).
 *
 * BibTeX's inputs come from the .aux (`\bibdata`, `\bibstyle`); biblatex's
 * from the .bcf datasources. Directories are searched in the order the build
 * gives BIBINPUTS and BSTINPUTS.
 */
export function bibliographyInputs({ auxText = '', bcfText = '', searchDirs = [] }) {
  const names = new Set()
  for (const match of auxText.matchAll(/\\bibdata\{([^}]*)\}/g)) {
    for (const name of match[1].split(',').map(part => part.trim()).filter(Boolean)) names.add(/\.bib$/i.test(name) ? name : `${name}.bib`)
  }
  for (const match of auxText.matchAll(/\\bibstyle\{([^}]*)\}/g)) {
    const name = match[1].trim()
    if (name) names.add(/\.bst$/i.test(name) ? name : `${name}.bst`)
  }
  for (const match of bcfText.matchAll(/<bcf:datasource[^>]*type="file"[^>]*>([^<]+)<\/bcf:datasource>/g)) {
    names.add(match[1].trim())
  }
  const files = {}
  for (const name of [...names].sort()) {
    const dir = searchDirs.find(candidate => existsSync(join(candidate, name)))
    files[name] = dir ? createHash('sha256').update(readFileSync(join(dir, name))).digest('hex') : null
  }
  return { files }
}

/**
 * Whether the inputs differ from the ones recorded with the cached .bbl. No
 * record means the .bbl's inputs are unknown, which counts as changed once a
 * pass names any input.
 */
export function bibliographyInputsChanged(previous, current) {
  if (!Object.keys(current?.files || {}).length) return false
  if (!previous || typeof previous.files !== 'object' || !previous.files) return true
  return JSON.stringify(previous.files) !== JSON.stringify(current.files)
}

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'
import { isSolutionPage } from '../../shared/solution-pages.mjs'

/**
 * The page a publication posts for one `page-info.json` entry.
 *
 * `page-info.json` is the AUTHORING page list. A homework master renders
 * twice, the student handout (`<stem>.html`) and the whole assignment
 * (`<stem>-solutions.html`), and the linker (`book-link.mjs`,
 * `authoringPages`) lists the whole assignment once so the author sees one
 * page. A publication is not an author: it posts the handout, so a solutions
 * entry here names its handout, which the linker left beside it on disk. No
 * handout means nothing to post, and the inventory refuses by name rather
 * than falling through to the solutions file. Skip, chat#10483037: "it is not
 * fucking possible, for anyone to look at a fucking solution." Measured
 * 2026-11-14: `class-publish live --refresh homework-07 --stage-only` staged
 * `homework/homework-07-solutions.html` (23 solution blocks) and no student
 * page, because this function took the authoring list as the posting list.
 */
function publishedPageFor(output, page) {
  const file = page?.file
  if (typeof file !== 'string' || !/\.html?$/i.test(file)) return null
  if (!isSolutionPage({ file, page })) return file
  const handout = file.replace(/(?:-|\.)solutions(\.html?)$/i, '$1')
  if (handout === file || !existsSync(join(output, handout)) || !statSync(join(output, handout)).isFile()) {
    throw new Error(`${file} is a solutions page and its student page ${handout} is not in this build; a publication never posts solutions`)
  }
  return handout
}

/** Inventory rendered pages and their referenced assets, excluding the copied source tree. */
export function inventoryRenderedDocuments(output) {
  const pages = JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
  const roots = [...new Set(pages.map(page => publishedPageFor(output, page)).filter(Boolean))]
  for (const mainFile of roots) {
    if (mainFile.startsWith('/') || mainFile.split(/[\\/]/).includes('..')) {
      throw new Error(`Invalid rendered page path: ${mainFile}`)
    }
  }
  // Navigation to a neighbouring course page must not refresh that page.
  // Embedded HTML belongs to the render and retains its own dependencies.
  const rendered = collectHtmlArtifactPaths(output, { mainFiles: roots, renderDependenciesOnly: true })
  const downloads = collectHtmlArtifactPaths(output, {
    mainFiles: rendered.paths.filter(path => /\.html?$/i.test(path)), followHtmlLinks: false,
  })
  const isDownload = path => /\.(?:pdf|zip)$/i.test(path)
  const paths = new Set([...rendered.paths, ...downloads.paths.filter(isDownload)])
  const missing = new Set([...rendered.missing, ...downloads.missing.filter(isDownload)])
  // The course's assignment publisher also places these generated companions;
  // older assignments link them from the index rather than the assignment.
  for (const page of roots) {
    const match = page.match(/^(homework|exams)\/(.+)\.html?$/i)
    if (!match || match[2].endsWith('-solutions')) continue
    for (const extension of ['zip', 'pdf']) {
      const path = posix.join(match[1], 'handouts', `${match[2]}-handout.${extension}`)
      if (existsSync(join(output, path)) && statSync(join(output, path)).isFile()) paths.add(path)
    }
  }
  const files = [...paths].map(path => {
    const bytes = readFileSync(join(output, path))
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  return { files, missing: [...missing].sort() }
}

/**
 * Every file of the named publication halves, with its hash.
 *
 * Extracted from the `published-tree` route so the inventory rule is readable
 * and testable in one place: each file is already served at
 * `/docs/<name>/static/<path>`, so publishing fetches them from there and
 * checks them against these hashes.
 *
 * Symlinks are followed, not listed: the static tree shares its identical
 * files with the app tree as relative links
 * (`linkIdenticalStaticToApp`), and each link is the file it points at for
 * inventory purposes — same path, same size, same hash as before the link
 * pass. A link whose target is a directory is descended; a dangling link
 * throws naming the path, because an inventory that silently dropped a page
 * is how a stale page stands in front of a class. Directory cycles are
 * guarded by realpath so a corrupt tree fails loudly instead of hanging.
 */
export function inventoryPublicationHalves(output, halves) {
  const files = []
  const seenDirs = new Set()
  const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  const walk = (dir, prefix) => {
    let key = dir
    try {
      key = realpathSync(dir)
    } catch {
      throw new Error(`cannot inventory ${prefix || dir}: the directory cannot be resolved`)
    }
    if (seenDirs.has(key)) return
    seenDirs.add(key)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, path)
        continue
      }
      if (entry.isSymbolicLink()) {
        let target
        try {
          target = statSync(full)
        } catch {
          throw new Error(`cannot inventory ${path}: the link points at nothing`)
        }
        if (target.isDirectory()) {
          walk(full, path)
          continue
        }
        if (!target.isFile()) continue
        files.push({ path, size: target.size, sha256: hashFile(full) })
        continue
      }
      if (entry.isFile()) {
        files.push({ path, size: statSync(full).size, sha256: hashFile(full) })
      }
    }
  }
  // One half keeps the paths it always had, so the class site publish sees
  // the same inventory it has always seen. More than one prefixes every
  // path, because two halves in one list with unprefixed paths is two files
  // at one name.
  for (const half of halves) walk(join(output, half), halves.length > 1 ? half : '')
  return files
}

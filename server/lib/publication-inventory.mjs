import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { collectHtmlArtifactFiles } from '../../cli/lib/html-artifact-files.mjs'

/** Inventory rendered pages and their referenced assets, excluding the copied source tree. */
export function inventoryRenderedDocuments(output) {
  const pages = JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
  const roots = [...new Set(pages.map(page => page.file).filter(file => /\.html?$/i.test(file || '')))]
  const files = new Map()
  const missing = new Set()
  for (const mainFile of roots) {
    if (mainFile.startsWith('/') || mainFile.split(/[\\/]/).includes('..')) {
      throw new Error(`Invalid rendered page path: ${mainFile}`)
    }
    const artifact = collectHtmlArtifactFiles(output, { mainFile })
    for (const file of artifact.files) {
      const bytes = Buffer.from(file.content, file.encoding)
      files.set(file.path, { path: file.path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
    }
    for (const path of artifact.missing) missing.add(path)
  }
  return { files: [...files.values()], missing: [...missing].sort() }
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

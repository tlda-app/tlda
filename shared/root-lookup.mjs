// Root-aware source resolution for multi-target projects.
//
// A project with two documents (e.g. a manuscript plus a supplementary
// appendix) builds one `<texBase>-lookup.json` and one `<texBase>-source-map.json`
// per target, each with page numbers local to its own document. On the canvas
// the targets' pages form one global sequence (the second target's pages
// follow the first's), which is the numbering every placement path consumes.
// Resolving a line therefore means finding which root it belongs to and
// offsetting its local page by the recorded page counts of the earlier
// targets — the same merge the viewer performs for source maps.
//
// Pure functions only: callers load each target's lookup (disk, cache, or
// HTTP) and pass the entries in target order, primary first. A single entry
// resolves exactly like the old bare-lookup readers.
export const basenameOf = file => String(file).split('/').pop()

/**
 * Normalize a project record's build targets to [{ texBase, mainFile, pages }]
 * in recorded order, primary first. Null when the record carries no usable
 * targets, in which case callers take the legacy single bare-lookup read.
 */
export function projectTargets(project) {
  const targets = Array.isArray(project?.targets) ? project.targets : []
  const normalized = []
  for (const target of targets) {
    const texBase = target?.texBase
    if (typeof texBase !== 'string' || !texBase) continue
    normalized.push({
      texBase,
      mainFile: typeof target?.mainFile === 'string' ? target.mainFile : null,
      pages: Number.isFinite(target?.pages) && target.pages > 0 ? Math.floor(target.pages) : 0,
    })
  }
  return normalized.length ? normalized : null
}

/** Highest local page number recorded in a lookup's lines, or 0. */
function maxLookupPage(lookup) {
  let max = 0
  for (const entry of Object.values(lookup?.lines || {})) {
    if (Number.isFinite(entry?.page) && entry.page > max) max = entry.page
  }
  return max
}

/**
 * A target's page count: the build's recorded count, else the highest page
 * its lookup maps. Recorded pages win because trailing pages can carry no
 * mapped line.
 */
export function targetPageCount(target, lookup) {
  if (Number.isFinite(target?.pages) && target.pages > 0) return Math.floor(target.pages)
  return maxLookupPage(lookup)
}

/** Global page offset of entries[index]: the page counts of earlier targets. */
export function pageOffsetFor(entries, index) {
  let offset = 0
  for (let i = 0; i < index; i++) offset += targetPageCount(entries[i], entries[i]?.lookup)
  return offset
}

const mainBasenameOf = entry =>
  entry?.mainFile ? basenameOf(entry.mainFile) : (entry?.lookup?.meta?.texFile || null)

const bareEntry = (entry, line) => entry?.lookup?.lines?.[String(line)] || null

function resolved(entry, index, offset, hit, matchedFile, line) {
  return {
    page: hit.page + offset,
    localPage: hit.page,
    x: hit.x,
    y: hit.y,
    content: hit.content,
    texFile: entry.lookup.meta?.texFile || (entry.mainFile ? basenameOf(entry.mainFile) : null),
    texBase: entry.texBase,
    targetIndex: index,
    matchedFile,
    line: Number(line),
  }
}

/**
 * Resolve a source line across per-target lookups in target order.
 *
 * entries: [{ texBase, mainFile, pages, lookup }] — lookup null when that
 * target's file is missing or unreadable; such entries are skipped.
 *
 * Order: `file:line` in every target first; a file naming a target's main
 * file resolves its bare line in that target only; otherwise the primary's
 * bare line is the legacy fallback for a named file; a bare line with no
 * file resolves in the first target that maps it. A named file that matches
 * a target's main file but whose line that target does not map fails rather
 * than landing on another file's line.
 *
 * Returns the position with the GLOBAL page plus which root resolved it, or
 * null. Callers name what was checked with describeLookups().
 */
export function resolveLineAcrossRoots(entries, file, line) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return null
  const base = file ? basenameOf(file) : null
  if (base) {
    for (let i = 0; i < list.length; i++) {
      const hit = list[i]?.lookup?.lines?.[`${base}:${line}`]
      if (hit) return resolved(list[i], i, pageOffsetFor(list, i), hit, base, line)
    }
    const mainIndex = list.findIndex(entry => mainBasenameOf(entry) === base)
    if (mainIndex >= 0) {
      const hit = bareEntry(list[mainIndex], line)
      if (hit) return resolved(list[mainIndex], mainIndex, pageOffsetFor(list, mainIndex), hit, base, line)
      return null
    }
    const primaryHit = bareEntry(list[0], line)
    if (primaryHit) return resolved(list[0], 0, 0, primaryHit, null, line)
    return null
  }
  for (let i = 0; i < list.length; i++) {
    const hit = bareEntry(list[i], line)
    if (hit) return resolved(list[i], i, pageOffsetFor(list, i), hit, null, line)
  }
  return null
}

/** Parse a lookup key to { file, line }; bare keys belong to the lookup's main file. */
export function parseLookupKey(key, lookup) {
  const colonIdx = String(key).indexOf(':')
  if (colonIdx >= 0) {
    return { file: String(key).slice(0, colonIdx), line: parseInt(String(key).slice(colonIdx + 1), 10) }
  }
  return { file: lookup?.meta?.texFile || null, line: parseInt(String(key), 10) }
}

/**
 * Every mapped line on a GLOBAL canvas page, across targets in order:
 * [{ file, line, x, y, content, texBase, targetIndex, globalPage }].
 * The reverse of resolveLineAcrossRoots, for pen strokes and arrows.
 */
export function scanLinesOnGlobalPage(entries, globalPage) {
  const list = Array.isArray(entries) ? entries : []
  const found = []
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]
    const lines = entry?.lookup?.lines
    if (!lines || typeof lines !== 'object') continue
    const localPage = globalPage - pageOffsetFor(list, i)
    for (const [key, hit] of Object.entries(lines)) {
      if (hit?.page !== localPage) continue
      const { file, line } = parseLookupKey(key, entry.lookup)
      if (!Number.isFinite(line)) continue
      found.push({ file, line, x: hit.x, y: hit.y, content: hit.content, texBase: entry.texBase, targetIndex: i, globalPage })
    }
  }
  return found
}

/**
 * Resolve a label or display number across per-target source maps in target
 * order: [{ texBase, map }]. Exact matches in every target precede fuzzy
 * matches, as within one map today. Returns { entry, texBase, targetIndex }.
 */
export function resolveLabelAcrossRoots(sourceMaps, query) {
  const list = Array.isArray(sourceMaps) ? sourceMaps : []
  const q = String(query).trim()
  for (const pass of ['exact', 'fuzzy']) {
    for (let i = 0; i < list.length; i++) {
      const labels = list[i]?.map?.labels || []
      const entry = pass === 'exact'
        ? labels.find(x => x.label === q || x.number === q)
        : labels.find(x => x.label?.includes(q) || x.number?.includes(q))
      if (entry) return { entry, texBase: list[i].texBase, targetIndex: i }
    }
  }
  return null
}

/** One line naming every lookup consulted, for accurate failure messages. */
export function describeLookups(entries, suffix = 'lookup.json') {
  return (Array.isArray(entries) ? entries : []).map(entry => {
    const name = entry?.texBase ? `${entry.texBase}-${suffix}` : suffix
    const lines = entry?.lookup?.lines
    if (!entry?.lookup) return `${name} (missing)`
    if (!lines || typeof lines !== 'object') return `${name} (unreadable)`
    return `${name} (${Object.keys(lines).length} lines)`
  }).join('; ')
}

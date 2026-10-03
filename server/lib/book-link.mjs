import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listArtifacts } from './build-artifacts.mjs'

/**
 * Assemble the retained artifacts into the book. Cheap, and stupid.
 *
 * Skip's model: *"Linking is cheap and should remain stupid… Given the
 * currently selected artifact for every root… Relinking the entire book after
 * every relevant build is fine."* And the rule that keeps it honest:
 * **"Linking must never cause compilation."**
 *
 * So this reads. It copies each selected artifact's output into the tree and
 * writes a table of contents over what it found. It does not render, does not
 * decide what needs rendering, does not consult a change set, and does not
 * know what a live root is. If a root has no retained artifact it gets a
 * visibly unbuilt entry — Skip, on a branch where only one chapter is live:
 * *"everything but that chapter would be frozen. linked in a technical sense
 * but not rebuilt ever."*
 *
 * It assembles into the build instance's `output/`, which is the handoff the
 * ordinary publication already expects: `applyIncrementalItem` takes each
 * replaced item by the same relative name in both trees, and `output` is in
 * `PUBLISH_REPLACED_ITEMS`. So the ASSEMBLED book is what crosses the
 * transaction, never one root's raw render — which is what stops a partial
 * state ever being live.
 */
export function linkBook({ project, branch = 'main', declaredRoots = [], into, storeRoot = null, log = console.log }) {
  if (!project || !into) throw new Error('linkBook requires project and into')
  const retained = listArtifacts(project, branch, storeRoot)
  const bySlug = new Map(retained.map(entry => [entry.provenance.root, entry]))
  mkdirSync(into, { recursive: true })

  // The app's own table of contents, `toc.json` in the output directory, in the
  // shape `aggregateBookToc` writes and `src/loaders` and `routedAppPageNumber`
  // already read: a `chapter` row per root, then that root's own headings
  // beneath it. Written here rather than in a file of my own invention — my
  // first version wrote `book-toc.json`, which is data beside the real
  // representation and visible to nobody.
  const toc = []
  const entries = []
  for (const root of declaredRoots) {
    const held = bySlug.get(root)
    if (!held) {
      // VISIBLY unbuilt, in the TOC the reader sees, not only in a report. A
      // root with nothing retained is a real state on a branch where it was
      // never built — Skip: *"everything but that chapter would be frozen"* —
      // and a silent gap is the one thing his authoring invariant forbids.
      entries.push({ root, built: false })
      toc.push({ title: `${root} — not built on this branch`, level: 'chapter', page: 1, targetFile: root, unbuilt: true })
      continue
    }
    for (const file of readdirSync(held.output)) {
      cpSync(join(held.output, file), join(into, file), { recursive: true })
    }
    // The root's own headings, from the toc.json its own render produced, so
    // the book's contents are the chapters' contents rather than a list of
    // filenames.
    const rootToc = readRootToc(held.output)
    const chapterTitle = rootToc[0]?.level === 'section' ? rootToc[0].title : root
    toc.push({
      title: chapterTitle, level: 'chapter', page: 1, targetFile: root,
      ...(rootToc[0]?.anchor ? { anchor: rootToc[0].anchor } : {}),
      // Provenance on the row the reader is looking at, which is what makes
      // "which build produced this" answerable from the page.
      build: { buildId: held.buildId, sourceRevision: held.provenance.sourceRevision, libraryRevision: held.provenance.libraryRevision ?? null },
    })
    for (const heading of rootToc.slice(rootToc[0]?.level === 'section' ? 1 : 0)) {
      toc.push({ title: heading.title, level: 'subsection', page: 1, anchor: heading.anchor, targetFile: root })
    }
    entries.push({
      root,
      built: true,
      // The provenance travels to the page, because Skip's authoring invariant
      // asks for it: *"It should be possible to identify which source/build
      // produced the artifact currently being displayed."*
      buildId: held.buildId,
      sourceRevision: held.provenance.sourceRevision,
      libraryRevision: held.provenance.libraryRevision ?? null,
      retainedAt: held.provenance.retainedAt,
    })
  }

  // Roots that were retained but are not declared on this branch: reported
  // rather than dropped silently, since a retained artifact nothing links to is
  // either a stale declaration or a bug, and both are worth seeing.
  const undeclared = retained.map(entry => entry.provenance.root).filter(root => !declaredRoots.includes(root))
  const report = {
    project, branch,
    linkedAt: new Date().toISOString(),
    entries,
    ...(undeclared.length > 0 ? { undeclaredRetainedRoots: undeclared } : {}),
  }
  writeFileSync(join(into, 'toc.json'), `${JSON.stringify(toc, null, 2)}\n`)
  // The linker's own record, beside the reader-facing TOC: what it assembled,
  // from which builds, and what it could not.
  writeFileSync(join(into, 'link-report.json'), `${JSON.stringify(report, null, 2)}\n`)
  const builtCount = entries.filter(entry => entry.built).length
  log(`[link] ${project}@${branch}: ${builtCount} of ${entries.length} roots linked from retained artifacts`
    + `${undeclared.length > 0 ? `, ${undeclared.length} retained root(s) not declared here` : ''}`)
  return report
}

/** A root's own headings, as its render wrote them. Absent is empty. */
function readRootToc(output) {
  const path = join(output, 'toc.json')
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    // A root whose own TOC is malformed still links — its page is there and the
    // reader can read it. Said out loud rather than swallowed, because the
    // book's contents will be missing that chapter's sections.
    console.error(`[link] ${output}: could not read the root's own toc.json, linking it without sections: ${error?.message || error}`)
    return []
  }
}


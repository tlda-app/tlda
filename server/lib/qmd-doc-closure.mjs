// Extraction's side of the qmd closure: the policy for turning a closure into a
// materialized standalone project, plus the wiring that supplies the adapter with
// the three readers that live here.
//
// THE ADAPTER MOVED to `shared/qmd-doc-closure.mjs`, so the daemon can ask the same
// question. What stayed is what is extraction's alone: `materializeDocClosure`.
//
// `computeDocClosure` keeps its two-argument signature, so every existing caller —
// `bin/extract-qmd-project.mjs`, the tests — is untouched by the move.
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

import {
  DocClosureBuilder,
  DocClosureError,
  computeDocClosure as computeDocClosureWith,
} from '../../shared/qmd-doc-closure.mjs'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots } from '../../shared/qmd-deck-roots.mjs'
import { isQuartoRenderOutput } from '../../shared/source-manifest.mjs'

// The three readers the adapter cannot import, in one place. A second consumer
// supplies its own; nothing here is a default for anyone else.
const EXTRACTION_DEPS = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }

export { DocClosureBuilder, DocClosureError }

/** One document's closure, with extraction's readers supplied. */
export function computeDocClosure(courseDir, docRel) {
  return computeDocClosureWith(courseDir, docRel, EXTRACTION_DEPS)
}

export function materializeDocClosure(closure, outDir) {
  const out = resolve(outDir)
  mkdirSync(out, { recursive: true })
  for (const entry of readdirSync(out)) {
    if (entry === '.git') continue
    rmSync(join(out, entry), { recursive: true, force: true })
  }
  let bytes = 0
  for (const rel of closure.files) {
    const to = join(out, rel)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(closure.sources[rel], to)
    bytes += statSync(to).size
  }
  if (closure.quartoYml.mode === 'verbatim') {
    copyFileSync(closure.quartoYml.abs, join(out, '_quarto.yml'))
  } else {
    writeFileSync(join(out, '_quarto.yml'), closure.quartoYml.text)
  }
  bytes += statSync(join(out, '_quarto.yml')).size

  // Self-check: no symlink survived, no render output travels, the entrypoints
  // exist. The operation asserting its own contract before pushing.
  const problems = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const rel = relative(out, abs).replace(/\\/g, '/')
      if (entry.name === '.git') continue
      if (lstatSync(abs).isSymbolicLink()) {
        problems.push(`symlink in materialized tree: ${rel}`)
        continue
      }
      if (entry.isDirectory()) {
        walk(abs)
        continue
      }
      if (isQuartoRenderOutput(rel, closure.doc)) problems.push(`render output in materialized tree: ${rel}`)
    }
  }
  walk(out)
  if (!existsSync(join(out, closure.doc))) problems.push(`document missing after materialize: ${closure.doc}`)
  if (!existsSync(join(out, '_quarto.yml'))) problems.push('_quarto.yml missing after materialize')
  if (problems.length > 0) {
    throw new DocClosureError(`materialize self-check failed:\n  ${problems.join('\n  ')}`)
  }
  return { files: closure.files.length + 1, bytes }
}

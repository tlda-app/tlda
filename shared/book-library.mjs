// The book's dead boundary: which references do not expand the live project.
//
// Skip's definition, 2026-10-04: *"all but the chapter are library"*, *"it should be
// chapters/shared/... which symlinks root/shared"*, *"and being in root/shared ... is
// what makes it library"*, *"or root/data"*. So library is a PATH rule — a reference
// whose RESOLVED location lies under the repo root's `shared/` or `data/` — and not a
// heuristic about names or content.
//
// TWO RULES, NOT ONE. A chapter genuinely refers to `shared-code.qmd` through
// `{{< include >}}`, so the dependency walk is right to find it. What removes it is
// SPEC §3's dead boundary: a link from a live root into the book library is dead even
// though the document refers to it. The walk follows references; the book layer cuts
// the ones landing in library. Collapsing those into one rule — filtering inside the
// walker — would make the walk lie about what the document references, and §1/§19 put
// the deadness in the book layer precisely so the walk stays ordinary TLDA semantics.
//
// RESOLVE BEFORE TESTING, which is the whole trick. `chapters/shared-code.qmd` looks
// like neither `shared/` nor `data/` until the symlink is followed; a rule testing the
// written path admits every one of them. Measured on the course, six of seven tracked
// symlinks under `chapters/` resolve into `shared/`, and two different link names
// (`shared-code-webr.qmd`, `shared-webr-code.qmd`) resolve to the SAME generated file
// under `shared/`.
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

/**
 * Directories at the repo root that hold library material.
 *
 * Skip named both: `root/shared` and `root/data`. A directory whose name merely
 * STARTS with one of these — `shared-assets/` — is not library, which is why the
 * comparison below is on whole path segments.
 */
export const LIBRARY_DIRS = ['shared', 'data']

/**
 * Does `rel`, inside the project at `treeRoot`, resolve into the book library?
 *
 * Returns false rather than throwing when the path cannot be resolved. An
 * unresolvable reference is a missing dependency, which the caller already reports;
 * treating it as library would delete it from the closure under a different name and
 * lose that report. The lexical path is still tested in that case, so a reference
 * written as `shared/x.csv` is library whether or not the file exists.
 */
export function resolvesIntoBookLibrary(treeRoot, rel) {
  const root = resolve(treeRoot)
  // The written path first: this is what catches a reference into library whose
  // target is absent, and it needs no filesystem.
  if (isUnderLibrary(rel)) return true
  let real
  try {
    real = realpathSync(resolve(root, rel))
  } catch {
    return false
  }
  // `realpathSync` on the root too: on macOS `/var` is a link to `/private/var`, so a
  // tree under a temp directory has a different real root than its written one, and
  // comparing one resolved path against one unresolved root yields `../…` for
  // everything.
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    realRoot = root
  }
  const inside = relative(realRoot, real)
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return false
  return isUnderLibrary(inside)
}

/** First whole segment of a project-relative path is a library directory. */
function isUnderLibrary(rel) {
  const normalized = String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized) return false
  const [head] = normalized.split('/')
  // `chapters/data -> ../data` resolves to `data` with NO trailing segment, so the
  // bare directory has to count. Testing only `data/<something>` missed it, which the
  // course's own layout caught.
  return LIBRARY_DIRS.includes(head)
}

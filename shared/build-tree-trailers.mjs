// build-tree-trailers.mjs — the tree a revision's build must be assembled from.
//
// A revision commit carries it as a git trailer in the message body:
//
//   Tlda-Build-Tree: <40-hex commit>
//
// WHY IT IS A TRAILER. The server learns of a submission from a pushed ref and never from a
// payload, so there is no field to put this in: `admitBuild` derives everything it has from
// the ref it received. A trailer arrives WITH the revision, is immutable with it, and is
// read where the actor trailers are already read — `build-dispatch.mjs`'s
// `readRevisionActor` at admission. No new transport, no side channel, and no guessing which
// `refs/tlda/build-tree/*` belongs to which revision.
//
// WHY A REVISION NEEDS ONE AT ALL. A project's revision is its document closure, which
// deliberately excludes files the render needs — a theme, filters, `_extensions`. The
// closure is what gets versioned (`shadow-repo.mjs`'s `versionedFiles`) and what triggers
// rebuilds (`build-worker.mjs`'s scope read), and making it the build tree instead would
// version `quarto add` output and make one library edit rebuild every book root. So the
// revision names a second, fuller commit for assembly and keeps its own identity.
//
// ABSENCE IS NOT A SIGNAL, AND NOT A PERMISSION. A reader that finds no trailer cannot
// assemble anything: it does not know whether this revision's tree is sufficient, and finding
// out by building it is how a render produces the wrong source and then fails on a missing
// extension, pointing at the wrong cause. Every writer that forms a revision names its build
// tree, so absence means a writer that has not been brought under that rule — including every
// revision written before this field existed.

/** `Tlda-Build-Tree: <sha>`, on its own line, surrounding whitespace ignored. */
/** Any line claiming to be this trailer, however malformed its value. */
const KEY_RE = /^Tlda-Build-Tree:/i

const BUILD_TREE_RE = /^Tlda-Build-Tree:\s*([0-9a-f]{40})\s*$/i

/**
 * The trailer line for a revision whose build tree is `commit`, or `null` when there is
 * nothing to say.
 *
 * `null` for a missing commit and `null` when the build tree IS the revision's own parent
 * commit is NOT decided here — the caller knows which commit it is writing and whether the
 * two are the same. This only formats.
 */
export function buildTreeMessageBody(commit) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/i.test(commit)) return null
  return `Tlda-Build-Tree: ${commit.toLowerCase()}`
}

/**
 * The build-tree commit a revision message names, or `null` when it names none.
 *
 * REFUSES RATHER THAN CHOOSING. A message carrying two of these, or one whose value is not a
 * commit sha, is malformed — and the first valid line is not a safe answer to a malformed
 * message: it decides which of two trees a build assembles by whichever happens to be
 * earlier, and the build then succeeds against the wrong source while reporting the right
 * revision.
 *
 * Line-wise like `parseActorTrailers`, so the trailer need not sit in the final paragraph —
 * the revision commit already carries its actor trailers in a paragraph of their own.
 *
 * `null` only for a message with no such line at all. That is distinct from a malformed one
 * and the caller must treat it as such: absence means this revision names no build tree,
 * which is a fact about the revision, while malformation means the message cannot be read.
 */
export function parseBuildTreeTrailer(message) {
  if (typeof message !== 'string') return null
  const found = []
  for (const raw of message.split('\n')) {
    const line = raw.trim()
    if (!KEY_RE.test(line)) continue
    const match = BUILD_TREE_RE.exec(line)
    if (!match) throw new Error(`malformed Tlda-Build-Tree trailer: ${line}`)
    found.push(match[1].toLowerCase())
  }
  if (found.length > 1) {
    const unique = [...new Set(found)]
    throw new Error(unique.length === 1
      ? `Tlda-Build-Tree is repeated ${found.length} times`
      : `Tlda-Build-Tree names ${unique.length} different commits: ${unique.join(', ')}`)
  }
  return found[0] ?? null
}

// ─── The document roots a revision was formed for ────────────────────────────
//
//   Tlda-Document-Roots: ["spinoff1.tex"]
//
// WHY. A relink can change the project's declared roots (its main file, a root
// dropped) without changing any file the previous render read: fine-balance's
// relink to `spinoff1.tex` dropped a PDF root, its revision deleted only that
// PDF, and the build decided `outside-tree` and rendered nothing, because the
// relevance check compares changed FILES with the previous render's inputs and
// a root is not a file. The writer that names the build tree records the roots
// beside it, so the worker can compare this revision's roots with those of the
// revision its last successful render was built from.
//
// A JSON array of project-relative paths, sorted, so equal sets are equal text.
// ABSENCE means a writer that predates this field: it proves nothing either way.

const ROOTS_KEY_RE = /^Tlda-Document-Roots:/i

/** The trailer line for these roots, or `null` for none. */
export function documentRootsMessageBody(roots) {
  const list = [...new Set((roots || []).filter(root => typeof root === 'string' && root))].sort()
  return list.length ? `Tlda-Document-Roots: ${JSON.stringify(list)}` : null
}

/**
 * The roots a revision message names, `null` when it names none. Refuses a
 * repeated or unreadable trailer rather than choosing, like the build tree.
 */
export function parseDocumentRootsTrailer(message) {
  if (typeof message !== 'string') return null
  const found = []
  for (const raw of message.split('\n')) {
    const line = raw.trim()
    if (!ROOTS_KEY_RE.test(line)) continue
    let value
    try { value = JSON.parse(line.slice(line.indexOf(':') + 1).trim()) } catch {
      throw new Error(`malformed Tlda-Document-Roots trailer: ${line}`)
    }
    if (!Array.isArray(value) || !value.every(root => typeof root === 'string' && root)) {
      throw new Error(`malformed Tlda-Document-Roots trailer: ${line}`)
    }
    found.push(value)
  }
  if (found.length > 1) throw new Error(`Tlda-Document-Roots is repeated ${found.length} times`)
  return found[0] ? [...found[0]].sort() : null
}

/** Whether two root lists name the same set. */
export function sameDocumentRoots(a, b) {
  const left = [...new Set(a || [])].sort()
  const right = [...new Set(b || [])].sort()
  return left.length === right.length && left.every((root, i) => root === right[i])
}

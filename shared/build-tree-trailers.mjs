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
// ABSENCE IS NOT A SIGNAL. A revision carries no trailer when its tree and its branch's tree
// are the same commit — a commit cannot name its own sha — and also when it predates this
// field, or when the daemon that wrote it does. None of those is distinguishable from the
// others and none needs to be: a reader with no trailer assembles the revision, which is
// what every build did before this existed.

/** `Tlda-Build-Tree: <sha>`, on its own line, surrounding whitespace ignored. */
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
 * The build-tree commit a revision message names, or `null`.
 *
 * Line-wise like `parseActorTrailers`, so the trailer need not be in the final paragraph —
 * the revision commit already carries its actor trailers in a paragraph of their own and
 * neither should have to care where the other sits.
 *
 * The FIRST match wins and later ones are ignored, matching the actor parser: a message with
 * two different build trees is malformed, and taking the first is at least deterministic
 * rather than dependent on how the message was assembled.
 */
export function parseBuildTreeTrailer(message) {
  if (typeof message !== 'string') return null
  for (const line of message.split('\n')) {
    const match = BUILD_TREE_RE.exec(line.trim())
    if (match) return match[1].toLowerCase()
  }
  return null
}

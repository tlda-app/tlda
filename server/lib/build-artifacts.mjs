import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { getProjectsDir } from './project-store.mjs'

// One process for every unchanged file: clone the previous build's file with
// clonefile(2), then copy the new staged file's metadata onto the clone
// without rewriting its data. Darwin copyfile.h: metadata = ACL | STAT |
// XATTR, excluding DATA; this also removes prior-only xattrs and restores
// nanosecond timestamps. A `cp -c` per file cost 1.6 s on a 185-file deck.
const CLONE_WITH_STAGED_METADATA = String.raw`
import ctypes, json, os, sys
lib = ctypes.CDLL(None, use_errno=True)
lib.clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
lib.clonefile.restype = ctypes.c_int
lib.copyfile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_uint32]
lib.copyfile.restype = ctypes.c_int
CLONE_NOFOLLOW = 1 << 0
CLONE_NOOWNERCOPY = 1 << 1
COPYFILE_METADATA = (1 << 0) | (1 << 1) | (1 << 2)
COPYFILE_NOFOLLOW = (1 << 18) | (1 << 19)
results = []
for previous, staged, clone in json.load(sys.stdin):
    try:
        previous, source, target = map(os.fsencode, (previous, staged, clone))
        if lib.clonefile(previous, target, CLONE_NOFOLLOW | CLONE_NOOWNERCOPY) != 0:
            error = ctypes.get_errno()
            raise OSError(error, 'clonefile: ' + os.strerror(error))
        if lib.copyfile(source, target, None, COPYFILE_METADATA | COPYFILE_NOFOLLOW) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        before, after = os.stat(source), os.stat(target)
        for field in ('st_mode', 'st_uid', 'st_gid', 'st_mtime_ns', 'st_atime_ns', 'st_flags'):
            if getattr(before, field) != getattr(after, field):
                raise RuntimeError('COW metadata differs: ' + field)
        results.append(None)
    except Exception as error:
        results.append(str(error))
json.dump(results, sys.stdout)
`

/**
 * Retained artifacts: one immutable compiled result per root per build.
 *
 * Skip's model: *"Compiled artifacts are persistent and retained outside the
 * normal source tree… Artifacts should be associated with the source
 * state/build that produced them."* And the property the design rests on:
 * *"If a merged source state already has a compiled artifact, receiving that
 * source state does not require recompiling it."*
 *
 * IMMUTABLE PER BUILD, SELECTED SEPARATELY. A build writes
 * `<branch>/<root>/<sourceRevision>/` and never writes it again; a later build
 * of the same root writes a NEW directory beside it. Root plus branch *selects*
 * a retained result; it is not permission to overwrite one. My first version
 * keyed the directory on root and branch alone and replaced it in place, so a
 * workspace holding A1 lost its bytes the moment the producing branch built A2
 * — artifact history overwritten by the next build, which is the opposite of
 * what "retained" means.
 *
 * IDENTITY IS THE ROOT, ITS BRANCH AND THE REVISION THAT PRODUCED IT. NOT A
 * CLOSURE HASH, and that is the trap the whole design turns on: shared code is
 * inside a root's dependency closure, so hashing the closure puts shared code
 * in the key, and one merge of shared code then changes the key of all 35 roots
 * and misses every artifact — a full rebuild after every merge, reached without
 * anyone writing a dependency graph. The library version is recorded BESIDE the
 * artifact as provenance, never in its identity: Skip, *"shared code is in
 * nobody's live root set."*
 *
 * OUTSIDE THE INSTANCE. The worker destroys its build instance in a `finally`,
 * so anything authoritative kept inside it dies with the build. These live
 * under the projects directory, beside the project rather than in its source or
 * its published output.
 */

export const slug = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_')

// A retained build's own identity, distinct from the revision it was built
// from. Two builds of the SAME revision are two builds -- a rebuild after a
// toolchain change, a retry after a failure -- and replacing the first with the
// second destroys an artifact something may have selected. The revision is
// provenance; this is identity.
let buildCounter = 0
export const newBuildId = () => `${Date.now().toString(36)}-${(buildCounter += 1).toString(36)}`

/**
 * `storeRoot` is injectable for one reason: without it this module could not be
 * exercised at all. Its only dependency was `getProjectsDir()`, which requires
 * the whole project store to be initialised, and the first attempt to verify
 * A1-survives-A2 blocked before printing a single result. A property that
 * cannot be run is a property nobody has checked.
 */
export function configuredArtifactStoreRoot(env = process.env) {
  return env.TLDA_PREVIEW_ARTIFACT_STORE || env.TLDA_BUILD_EXECUTOR_ROOT || null
}

export function artifactStoreDir(project, storeRoot = null) {
  return join(storeRoot || getProjectsDir(), '.build-artifacts', slug(project))
}

/** Every retained build of one root on one branch. */
export function rootStoreDir(project, root, branch = 'main', storeRoot = null) {
  return join(artifactStoreDir(project, storeRoot), slug(branch), slug(root))
}

/**
 * One immutable build, by its own build id. Identical output can share physical
 * extents with an earlier build through copy-on-write, never a shared inode.
 */
export function artifactDir(project, root, branch, buildId, storeRoot = null) {
  if (!buildId) throw new Error('artifactDir requires the build id of the retained artifact')
  return join(rootStoreDir(project, root, branch, storeRoot), slug(buildId))
}

/**
 * One lock per project's store, held by everything that writes a selection and
 * by the reclaim (`bin/reclaim-build-caches.mjs`) around each removal. The
 * reclaim re-reads every selection under it, so a build selected after its scan
 * is never removed. Readers do not take it: a preview that prepared an exact
 * build id reads it later without the lock.
 *
 * A file lock, because the reclaim is a separate process. It lives beside the
 * store rather than in it, so no walk of the store ever meets it.
 */
export async function withArtifactSelectionLock(project, storeRoot, fn) {
  const path = join(storeRoot || getProjectsDir(), '.build-artifact-locks', slug(project))
  mkdirSync(dirname(path), { recursive: true })
  let compromised = null
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 120000,
    update: 15000,
    retries: { retries: 80, minTimeout: 50, maxTimeout: 2000 },
    onCompromised: error => { compromised = error },
  })
  try {
    const result = await fn()
    if (compromised) throw compromised
    return result
  } finally {
    await release().catch(error => console.error(`[artifact] ${project}: selection lock at ${path}.lock failed to release: ${error?.message || error}`))
  }
}

const selectionPath = (project, root, branch, storeRoot = null) => join(rootStoreDir(project, root, branch, storeRoot), 'selected.json')

// Match the existing retained-build-sharing repair's equal-byte paths, but use
// COW clones so even an accidental later write cannot change an earlier build.
// Never follow a previous artifact's links into mutable external files.
async function collectUnchangedOutput(staged, previous, buildId, previousBuildId, copies, temporaryDir, parts = []) {
  // This prevention targets APFS. Other platforms retain their complete copy;
  // the Darwin metadata operation below must never be substituted there.
  if (process.platform !== 'darwin') return
  if (!lstatSync(previous, { throwIfNoEntry: false })?.isDirectory()) return
  for (const entry of readdirSync(staged, { withFileTypes: true })) {
    const from = join(staged, entry.name)
    const previousName = parts.length === 1 && parts[0] === '_assets' && entry.name === buildId
      ? previousBuildId : entry.name
    const candidate = join(previous, previousName)
    if (entry.isDirectory()) {
      await collectUnchangedOutput(from, candidate, buildId, previousBuildId, copies, temporaryDir, [...parts, entry.name])
    } else if (entry.isFile()) {
      const held = lstatSync(candidate, { throwIfNoEntry: false })
      const current = lstatSync(from)
      if (!held?.isFile() || held.mode !== current.mode || held.size !== current.size) continue
      if (!readFileSync(from).equals(readFileSync(candidate))) continue
      // Cloned by the one helper process in shareUnchangedOutput.
      copies.push({ from, candidate, temporary: join(temporaryDir, String(copies.length)) })
    }
  }
}

async function shareUnchangedOutput(staged, previous, buildId, previousBuildId, incoming) {
  const copies = []
  // Never borrow a name from rendered output, including a dangling symlink.
  // Only build/ is published; even failed cleanup cannot publish clone helpers.
  const temporaryDir = mkdtempSync(join(incoming, 'clones-'))
  try {
    await collectUnchangedOutput(staged, previous, buildId, previousBuildId, copies, temporaryDir)
    if (!copies.length) return
    // One native invocation per retention, rather than a process for every
    // file. A failed entry keeps its complete staged copy.
    const results = JSON.parse(await new Promise((resolve, reject) => {
      const child = execFile('python3', ['-c', CLONE_WITH_STAGED_METADATA], { encoding: 'utf8' }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
      child.stdin.on('error', reject)
      child.stdin.end(JSON.stringify(copies.map(({ from, candidate, temporary }) => [candidate, from, temporary])))
    }))
    for (const [index, { from, candidate, temporary }] of copies.entries()) {
      if (results[index] !== null) {
        console.warn(`[artifact] retained copy at ${from}; could not share ${candidate}: ${results[index] || 'no result'}`)
        continue
      }
      renameSync(temporary, from)
    }
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true })
  }
}

function readProvenance(dir, label) {
  const path = join(dir, 'provenance.json')
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    // Reported, never substituted. An artifact whose provenance cannot be read
    // has no identity, and labelling it from its directory name would invent
    // one — which is the thing provenance exists to prevent. Skip's invariant:
    // *"It should be possible to identify which source/build produced the
    // artifact currently being displayed."*
    throw new Error(`[artifact] ${label}: provenance is unreadable at ${path}: ${error?.message || error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`[artifact] ${label}: provenance at ${path} is not valid JSON: ${error?.message || error}`)
  }
  if (!parsed?.root || !parsed?.sourceRevision || !parsed?.buildId) {
    throw new Error(`[artifact] ${label}: provenance at ${path} names no root, build id or source revision`)
  }
  return parsed
}

/**
 * Retain one build's output, immutably, and select it.
 *
 * Staged and swapped: a retain that fails partway must not leave a half-written
 * artifact under a name something may select. The previous builds of this root
 * are untouched — this adds one.
 */
export async function retainArtifact({ project, root, branch = 'main', fromDir, sourceRevision, libraryRevision = null, referencedSources = [], tldaRole = null, storeRoot = null, buildId: providedBuildId = null }) {
  if (!project || !root || !fromDir) throw new Error('retainArtifact requires project, root and fromDir')
  if (!sourceRevision) throw new Error(`[artifact] ${root}: retaining requires the source revision that produced it`)
  if (!existsSync(fromDir)) throw new Error(`[artifact] ${root}: nothing to retain at ${fromDir}`)
  if (String(fromDir).startsWith(rootStoreDir(project, root, branch, storeRoot))) {
    throw new Error(`[artifact] ${root}: cannot retain an artifact from inside its own store directory`)
  }
  // The caller may supply the id when the artifact's CONTENT carries it -- a
  // qmd page's asset references are rewritten to include its build id, so the
  // id has to exist before the bytes are staged. Minted here otherwise.
  const buildId = providedBuildId || newBuildId()
  const target = artifactDir(project, root, branch, buildId, storeRoot)
  if (existsSync(target)) throw new Error(`[artifact] ${root}: build id ${buildId} is already retained`)
  let previous = null
  try {
    previous = resolveArtifact(project, root, branch, { storeRoot })
  } catch (error) {
    // An unavailable previous selection cannot prevent retaining a new build.
    console.warn(`[artifact] ${root}: retaining a fresh copy; previous selection cannot be shared: ${error.message}`)
  }
  if (previous?.miss) console.warn(describeArtifactMiss(previous))
  mkdirSync(dirname(target), { recursive: true })
  // A private wrapper keeps concurrent writers separate. Its output is nested
  // until the atomic rename, so listRootArtifacts never observes a half-build
  // while the clone subprocess yields to another reader.
  const incoming = mkdtempSync(`${target}.incoming-`)
  const staging = join(incoming, 'build')
  try {
    cpSync(fromDir, join(staging, 'output'), { recursive: true })
    if (previous && !previous.miss) {
      try {
        await shareUnchangedOutput(join(staging, 'output'), previous.output, buildId, previous.buildId, incoming)
      } catch (error) {
        // Sharing is optional: the complete independent staged copy remains usable.
        console.warn(`[artifact] ${root}: retained a complete copy; previous output could not be shared: ${error.message}`)
      }
    }
    writeFileSync(join(staging, 'provenance.json'), `${JSON.stringify({
      project, root, branch, buildId, sourceRevision,
      // Recorded, never part of the identity above. This is what lets a root
      // built against an older library be labelled rather than invalidated.
      libraryRevision,
      ...(referencedSources.length ? { referencedSources } : {}),
      ...(tldaRole ? { tldaRole } : {}),
      retainedAt: new Date().toISOString(),
    }, null, 2)}\n`)
    // Nothing is removed. The target name is new by construction, so a retain
    // adds an artifact and never replaces one -- including a rebuild of the same
    // revision, which is a different build and gets its own identity.
    renameSync(staging, target)
    // `root` IS RECORDED HERE AS WELL AS IN PROVENANCE, and the duplication is
    // the point: provenance lives inside the build directory, so when that whole
    // directory is the thing that went missing the selection is all that is left
    // to say which root lost its bytes. Without it a `build-missing` cache miss
    // could name the root only by its on-disk slug, which is lossy -- the slug
    // folds `/` and every other path character to `_`. Additive: a selection
    // written before this simply has no `root`, and the lookup falls back to
    // provenance exactly as it did.
    await withArtifactSelectionLock(project, storeRoot, () => {
      writeFileSync(selectionPath(project, root, branch, storeRoot), `${JSON.stringify({ buildId, root, sourceRevision, selectedAt: new Date().toISOString() }, null, 2)}\n`)
    })
    return { root, branch, buildId, sourceRevision, dir: target }
  } finally {
    rmSync(incoming, { recursive: true, force: true })
  }
}

/**
 * Transfer a retained artifact BY REFERENCE to another branch.
 *
 * Skip's merge requirement, in his words: *"When source history moves through
 * merges, the corresponding already-built artifacts should remain available to
 * the receiving branch/workspace. This does **not** necessarily mean copying
 * artifact bytes during a merge; artifacts can live in a shared parallel
 * artifact store, with the project state retaining enough identity/provenance to
 * recover the correct artifact."* And: *"when you merge into main, you explicitly
 * only merge artifacts associated with the live shit."*
 *
 * So this writes a SELECTION, not bytes: the receiving branch records which
 * branch holds the artifact and which build it is. Measured before this existed:
 * a root built on `chapter-a` was invisible from `main` — `readArtifact` returned
 * null for a source state that was already compiled, which is exactly the
 * recompile the requirement forbids.
 *
 * It is `explicit` in his sense — a caller names the root and the branches. There
 * is no event at which tlda learns a merge happened: his merges are ordinary git
 * in his own repository, and `tlda project merge` is a replay of tlda's history
 * onto a real branch rather than this. So the operation that invokes this is a
 * surface someone has to choose; this is the primitive it needs.
 */
export async function referenceArtifactOnBranch({ project, root, fromBranch, toBranch, buildId = null, storeRoot = null }) {
  if (!project || !root || !fromBranch || !toBranch) {
    throw new Error('referenceArtifactOnBranch requires project, root, fromBranch and toBranch')
  }
  if (fromBranch === toBranch) throw new Error(`[artifact] ${root}: cannot reference ${fromBranch} from itself`)
  // Resolved and selected under the selection lock, so the reclaim cannot
  // remove the build between this check and the selection that keeps it.
  return withArtifactSelectionLock(project, storeRoot, () => {
    // Resolve against the SOURCE branch, so a transfer of something that is not
    // there fails here rather than leaving a selection pointing at nothing.
    const held = resolveArtifact(project, root, fromBranch, { buildId, storeRoot })
    // A MISS IS STILL A REFUSAL HERE, and deliberately so: this writes a
    // selection pointing at bytes on another branch, and bytes that are gone
    // cannot be made available anywhere. Recompiling is the receiving branch's
    // own build's business, not a transfer's. The cause travels with the
    // refusal so the reader is not left to find out which of the two it was.
    if (held?.miss) {
      throw new Error(
        `[artifact] ${root}: cannot make ${fromBranch}'s build available to ${toBranch}.`
        + ` ${describeArtifactMiss(held)}`,
      )
    }
    if (!held) {
      throw new Error(
        `[artifact] ${root}: nothing retained on ${fromBranch}${buildId ? ` as ${buildId}` : ''},`
        + ' so there is no artifact to make available to ' + toBranch,
      )
    }
    mkdirSync(rootStoreDir(project, root, toBranch, storeRoot), { recursive: true })
    writeFileSync(selectionPath(project, root, toBranch, storeRoot), `${JSON.stringify({
      buildId: held.buildId,
      root,
      sourceRevision: held.provenance.sourceRevision,
      // The branch whose store holds the bytes. Absent means this branch's own.
      fromBranch,
      selectedAt: new Date().toISOString(),
    }, null, 2)}\n`)
    return { root, branch: toBranch, buildId: held.buildId, fromBranch }
  })
}

/**
 * WHY A SELECTED BUILD HAS NO BYTES.
 *
 * Compiled output is a cache: removing its bytes must cause recompilation, not
 * break the document. These are the two ways bytes can be gone while the source
 * history that produced them is untouched, and they differ in what survived to
 * say which revision to rebuild:
 *
 * - `output-missing` — the build directory and its provenance are there and
 *   only `output/` is gone, so the artifact still states its own revision.
 * - `build-missing` — the whole build directory is gone. The revision comes
 *   from the selection file instead, which records it beside the build id.
 *
 * NOT IN THIS LIST: corrupt metadata, which still throws. An unreadable or
 * malformed selection, a selection naming no build, and unreadable provenance
 * are not cache misses — they are a store that cannot say what it holds, and
 * reading them as "never built" is how a corrupt store quietly becomes a full
 * rebuild. That distinction is `35a26b62d`'s and it stands; what changes here
 * is only that absent BYTES stop being counted among them.
 *
 * ALSO NOT IN THIS LIST: deliberate eviction. Nothing on disk distinguishes an
 * evicted artifact from one that disappeared, because nothing evicts yet. The
 * missing information is a marker written where the removal happens, naming who
 * removed the bytes and when; it belongs to whatever does the evicting.
 */

/**
 * A cache miss, as a sentence carrying what the process already knows: which
 * build, which revision to rebuild from, and the path that is gone.
 */
export function describeArtifactMiss(miss) {
  const revision = miss.sourceRevision ? `, built from ${miss.sourceRevision}` : ', and no source revision is recorded for it'
  return `[artifact] ${miss.root}: selected build ${miss.buildId}${revision}, has no compiled output`
    + ` (${miss.cause}; nothing at ${miss.output}${miss.selectionPath ? `, selected by ${miss.selectionPath}` : ''})`
}

function readSelection(project, root, branch, storeRoot) {
  const path = selectionPath(project, root, branch, storeRoot)
  // ONLY genuine absence is ordinary. A selection file that exists and cannot
  // be read, or is malformed, or names no build, is a broken retained selection
  // — reported with its path.
  if (!existsSync(path)) return null
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`[artifact] ${root}: selection at ${path} is unreadable: ${error?.message || error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`[artifact] ${root}: selection at ${path} is not valid JSON: ${error?.message || error}`)
  }
  const buildId = parsed?.buildId || null
  if (!buildId) throw new Error(`[artifact] ${root}: selection at ${path} names no build id`)
  return {
    path,
    buildId,
    // Recorded beside the build id since `retainArtifact` first wrote one, and
    // it is what names the rebuild when the build directory itself is gone.
    sourceRevision: typeof parsed?.sourceRevision === 'string' ? parsed.sourceRevision : null,
    // The root's real source path, for the same reason. Absent in selections
    // written before it was recorded.
    root: typeof parsed?.root === 'string' && parsed.root ? parsed.root : null,
    // A SELECTION MAY POINT AT ANOTHER BRANCH'S BYTES. That is how a merged
    // source state keeps the artifact it already has without copying it --
    // `referenceArtifactOnBranch` writes `fromBranch`, and the lookup follows it.
    // Absent means this branch's own store, which is every selection a build
    // writes.
    fromBranch: typeof parsed?.fromBranch === 'string' && parsed.fromBranch ? parsed.fromBranch : null,
  }
}

/**
 * The selected retained build of one root, or a named one — entry, miss, or
 * nothing.
 *
 * Three outcomes, and they are three because the callers need to tell them
 * apart: an ENTRY with its bytes; `null` when nothing is retained for this root
 * at all; and a MISS when something is selected but its compiled output is
 * gone. A miss carries everything a rebuild needs — root, branch, build id and
 * source revision — so the caller can recompile rather than guess.
 *
 * Corrupt metadata still throws, from `readSelection` and `readProvenance`.
 */
export function resolveArtifact(project, root, branch = 'main', { buildId = null, storeRoot = null } = {}) {
  let id = buildId
  // Which branch's store holds the bytes. The branch asked for, unless its
  // selection says the artifact lives on another one.
  let heldOn = branch
  let selection = null
  if (!id) {
    selection = readSelection(project, root, branch, storeRoot)
    if (!selection) return null
    id = selection.buildId
    if (selection.fromBranch) heldOn = selection.fromBranch
  }
  const dir = artifactDir(project, root, heldOn, id, storeRoot)
  const output = join(dir, 'output')
  if (!existsSync(output)) {
    // Provenance only when the build directory survived. Reading it from a
    // directory that is gone would invent the identity provenance exists to
    // prevent; the selection file answers for the revision instead.
    const retainedBuild = existsSync(dir)
    const provenance = retainedBuild ? readProvenance(dir, `${root}@${id}`) : null
    return {
      miss: true,
      cause: retainedBuild ? 'output-missing' : 'build-missing',
      // PROVENANCE FIRST, then the selection, then what the caller asked for.
      // The caller's `root` may be the on-disk slug -- `listArtifacts` and the
      // miss listing below walk the store's directory names -- and a slug is
      // not a path. The two recorded copies of the real path are preferred in
      // the order of how much else had to survive for them to be there.
      root: provenance?.root || selection?.root || root,
      branch, buildId: id, heldOn, dir, output, provenance,
      sourceRevision: provenance?.sourceRevision || selection?.sourceRevision || null,
      // Set when the CALLER named the build. An exact historical build is not
      // repairable by recompiling: a new render is a different build, and
      // substituting it for the one that was asked for would be the silent
      // substitution the retained store exists to prevent.
      requestedBuildId: buildId || null,
      selectionPath: selection?.path || null,
    }
  }
  return {
    root, branch, buildId: id, dir, output,
    // Where the bytes actually are, which differs from `branch` for a referenced
    // artifact. Reported rather than hidden: a reader that needs to know whether
    // this branch built it or inherited it can ask.
    heldOn,
    provenance: readProvenance(dir, `${root}@${id}`),
  }
}

/**
 * The selected retained build of one root, or a named one.
 *
 * `null` only when nothing is retained for that root. Unchanged contract: a
 * caller that has not been taught what a cache miss is still gets the refusal
 * it has always got, rather than a truthy record it would mistake for bytes.
 * Callers that handle a miss call `resolveArtifact`.
 */
export function readArtifact(project, root, branch = 'main', options = {}) {
  const resolved = resolveArtifact(project, root, branch, options)
  if (resolved?.miss) throw new Error(describeArtifactMiss(resolved))
  return resolved
}

/**
 * The selected artifact when its bytes are there, and otherwise nothing —
 * with the miss REPORTED, never swallowed.
 *
 * This is what "compiled output is a cache" means at a call site that asks
 * whether a root has a retained build: missing bytes answer no, which is
 * already the answer that makes `ordinaryRootsToCompile` recompile the root.
 * `onMiss` is required in practice rather than optional in spirit — a miss
 * that no one reports is the quiet full rebuild `35a26b62d` removed.
 */
export function retainedArtifact(project, root, branch = 'main', { storeRoot = null, onMiss = () => {} } = {}) {
  const resolved = resolveArtifact(project, root, branch, { storeRoot })
  if (resolved?.miss) {
    onMiss(resolved)
    return null
  }
  return resolved
}

/** Every retained build of one root. */
export function listRootArtifacts(project, root, branch = 'main', storeRoot = null) {
  const dir = rootStoreDir(project, root, branch, storeRoot)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(entry => existsSync(join(dir, entry, 'output')))
    .map(entry => ({
      root, branch, buildId: entry, dir: join(dir, entry),
      output: join(dir, entry, 'output'),
      provenance: readProvenance(join(dir, entry), `${root}@${entry}`),
    }))
}

/**
 * Every selected root on one branch whose compiled output is gone.
 *
 * The store's own branch directory is the enumeration -- one entry per root
 * that has ever retained anything on this branch -- so this asks the same
 * question `listArtifacts` asks and keeps the answers it throws away. It reads
 * and classifies; it schedules nothing and removes nothing.
 *
 * Corrupt metadata is NOT swallowed into this list. A root whose selection or
 * provenance cannot be read raises from `resolveArtifact`, because a store that
 * cannot say what it holds is not a cache miss and must not be repaired by
 * rendering over it.
 */
export function listArtifactCacheMisses(project, branch = 'main', storeRoot = null) {
  const dir = join(artifactStoreDir(project, storeRoot), slug(branch))
  if (!existsSync(dir)) return []
  const misses = []
  for (const entry of readdirSync(dir)) {
    const resolved = resolveArtifact(project, entry, branch, { storeRoot })
    if (resolved?.miss) misses.push(resolved)
  }
  return misses
}

/**
 * The selected artifact of every retained root on one branch, for the linker.
 *
 * A root whose bytes are gone is LEFT OUT and reported through `onMiss`, which
 * is the same answer `listRootArtifacts` has always given — it filters on
 * `output/` existing. Raising instead took the whole link phase down for every
 * root because one root's cache was gone, and `linkBook` already has the right
 * behaviour for a root it cannot find: a visibly unbuilt entry.
 */
export function listArtifacts(project, branch = 'main', storeRoot = null, { onMiss = () => {} } = {}) {
  const dir = join(artifactStoreDir(project, storeRoot), slug(branch))
  if (!existsSync(dir)) return []
  const selected = []
  for (const entry of readdirSync(dir)) {
    const held = retainedArtifact(project, entry, branch, { storeRoot, onMiss })
    // Keyed by the slug on disk, so the provenance's own `root` is the
    // authoritative name — a directory name is a slug, not a path.
    if (held) selected.push({ ...held, root: held.provenance.root })
  }
  return selected
}

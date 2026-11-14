import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { materializeAcceptedRevision } from './revision-tree-materializer.mjs'
import { CACHED_ITEMS, chunkCacheDirectories, levelsFor } from '../../shared/compiler-cache-items.mjs'
import { codeRegionsEqual } from '../../shared/markdown-code-regions.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'

// Timing is reported because this phase is HALF the wall clock of a build and
// it logs nothing. Measured 2026-09-12 on a chapter edit: 93s from save to
// served, of which ~48s elapsed between the revision being accepted and Quarto
// starting, with not one line written in between. A build that takes a minute
// doing invisible work reads as a stall, and the cost is invisible to whoever
// is deciding whether the pipeline needs attention.
//
// Each phase is timed separately because they scale on different things: the
// output seed and the source write scale with the SIZE OF THE PROJECT, not the
// size of the edit, which is the property that has to be attacked rather than
// merely measured.
const since = start => Math.round(Number(process.hrtime.bigint() - start) / 1e6)

export async function materializeBuildInstance({ name, sourceRevision, buildTree = null, lifecycle, seedProject = null, seedOutput = false, temporaryRoot = tmpdir(), materializeLinks = false, changedFiles = null, priorRevision = null, onAllocated = null }) {
  if (!name || !sourceRevision || !lifecycle) throw new Error('name, sourceRevision, and lifecycle are required')
  // THE TREE A BUILD IS ASSEMBLED FROM IS NOT ALWAYS ITS IDENTITY.
  //
  // `sourceRevision` stays the submission's identity: it is what provenance records, what
  // `shadow-repo.mjs` versions, and what the scope read triggers on. For a project whose
  // closure deliberately excludes files the render needs — a theme, filters, `_extensions` —
  // the submission also names the fuller commit its branch carried, and THAT is what the
  // render must see.
  //
  // ABSENCE REFUSES, and the message says what was observed rather than why.
  //
  // A revision that names no build tree cannot be assembled: this code cannot know whether
  // its tree happens to be sufficient, and assembling the revision to find out is how a
  // build renders the wrong source and then fails inside Quarto on a missing extension,
  // pointing at the wrong cause. A pre-release revision is exactly that case.
  //
  // So there is no inference here about who wrote it or what they meant. The fact is that
  // the tree to assemble is not named, and one settle under a daemon that names it is the
  // whole remedy.
  if (!buildTree) {
    throw new Error(`${name}: revision ${sourceRevision} lacks Tlda-Build-Tree, so the tree to assemble is not named`)
  }
  const revision = await lifecycle.readRevision(buildTree)
  if (!revision) {
    throw new Error(`build instance cannot read build tree ${buildTree} named by revision ${sourceRevision}`)
  }
  const instanceRoot = mkdtempSync(join(temporaryRoot, 'tlda-build-instance-'))
  // THE CREATOR OWNS WHAT IT ALLOCATED UNTIL IT HANDS IT BACK.
  //
  // Everything below can fail -- `cpSync` seeding an output or a cache, the
  // awaits that materialize the revision, and the explicit throw for a revision
  // missing a file. Nothing removed `instanceRoot` on any of those paths, so each
  // failure left a full private instance behind for good.
  //
  // On a full disk the pattern feeds itself: ENOSPC fails the seed copy, the
  // half-copied instance stays, the disk is fuller, and the next build is
  // likelier to fail the same way.
  //
  // WHAT IS ESTABLISHED, AND WHAT IS NOT. Measured by imac-push-to-deploy: a
  // large accumulation of undeleted private instances, and one surviving
  // instance beside one failed revision whose cause is this window. NOT
  // established: that this window produced most of them -- a worker killed
  // between allocation and either handler leaves an instance too, and nothing
  // in process can cover that. So this closes a window; it does not account for
  // the backlog, and the earlier version of this comment claimed it did.
  //
  // RETHROWN, NEVER SWALLOWED. The caller must still see exactly the failure it
  // would have seen; this adds cleanup, not tolerance, and a build that cannot
  // materialize its source must still refuse rather than proceed on a partial
  // tree.
  try {
    // Let the owning worker clean up cancellation/disconnect during the
    // awaited materialization, before this function can return the instance.
    onAllocated?.(instanceRoot)
    return await materializeInto({
      instanceRoot, name, sourceRevision, revision, lifecycle, seedProject, seedOutput, materializeLinks, changedFiles, priorRevision,
    })
  } catch (error) {
    // Only what THIS call created. `instanceRoot` came from `mkdtempSync` a few
    // lines up, so it cannot be a pre-existing instance or anything shared.
    try {
      rmSync(instanceRoot, { recursive: true, force: true })
    } catch (cleanupError) {
      // A CLEANUP THAT FAILS IS THE DEFECT ITSELF, SO IT CANNOT BE SILENT. The
      // first version swallowed this with a comment claiming "the throw below is
      // the report" -- but the throw below reports the MATERIALIZATION error,
      // not this one, so a failed removal left the orphan on disk and said
      // nothing. That is the swallowed error this project forbids, written into
      // a commit whose own message argued cleanup must not become tolerance.
      //
      // The report carries the orphan's PATH, because the reader who needs this
      // message is the one wondering where the disk went, and the process that
      // holds that answer is this one.
      throw new Error(
        `${error.message} — and its private build instance could not be removed:`
        + ` ${cleanupError?.message || cleanupError}. It remains at ${instanceRoot}`
        + ' and will not be cleaned up by anything else.',
        { cause: error },
      )
    }
    throw error
  }
}

// APFS CLONE, WHICH IS THE MECHANISM SKIP NAMED: *"start in a fucking reflink
// or whateve cow cp is called of the old one"*. `cp -Rc` clones rather than
// copying bytes, so carrying a 357MB render tree costs metadata instead of a
// read and a write of every file.
//
// A REFUSED CLONE THROWS. There is no silent fallback copy: substituting a byte
// copy of a 357MB tree is a different operation with a different cost, and
// choosing it silently is the fallback this repository forbids -- reporting it
// in a timing line afterwards does not authorize it. The one exception is the
// GNU retry below, which is an explicit measured spelling rather than a silent
// substitution. `cp -Rc` was verified on both filesystems that matter on the
// iMac -- the projects directory and the executor tmpdir -- before this
// landed, which is a measurement of that box today rather than a guarantee.
//
// A MISSING FLAG RETRIES WITH THE PORTABLE SPELLING. GNU cp has no `-c`, so
// the retry is `cp --reflink=auto -RP`: reflink where the filesystem allows,
// byte copy otherwise. That copy is the one case this file permits, and it is
// permitted by measurement, not by tolerance: on PIC the source
// (/app/server/persist, device 65056) and the destination (/tmp, device 21)
// are different filesystems, so a reflink is impossible and `--reflink=always`
// refuses every build with `Invalid cross-device link` (measured 2026-10-08
// on the app machine, including a dry `--reflink=auto` across those mounts).
// On 2026-10-08 every week3 unit build on PIC failed first with
// `cp: invalid option -- 'c'` because only the Darwin spelling was tried,
// then on the `--reflink=always` retry for exactly this reason.
//
// One AWAITED subprocess per carried tree, three per build, not one per file: this
// repository measured per-file spawning at ~8.5ms, where 800 files cost 6755ms
// against 434ms for 49, the file COUNT being the whole expense. Node's
// `copyFile` with `COPYFILE_FICLONE_FORCE` would avoid the spawn entirely and
// returns ENOSYS on this box's projects filesystem and tmpdir, so it is not
// available here -- which says that call is unsupported there, not that no
// in-process clone could exist.

// GNU cp reports an unknown short flag as `cp: invalid option -- 'c'` (BusyBox:
// `cp: invalid option -- c`). BSD cp says `illegal option`, so this matches
// only the Linux refusal, never a macOS failure and never a genuine clone
// refusal, which names a path instead of a flag.
function isCloneFlagUnsupported(error) {
  const text = `${error?.stderr || ''}\n${error?.message || ''}`
  return /invalid option -- ['"]?c['"]?/.test(text)
}

function cloneFailure(from, into, error, retried) {
  const detail = [error?.code ? `exit ${error.code}` : null, String(error?.stderr || '').trim() || error?.message]
    .filter(Boolean).join(' — ')
  const via = retried ? ' (`cp -Rc` unsupported here, `--reflink=auto -RP` also refused)' : ''
  return new Error(`[instance] cannot clone ${from} to ${into}: ${detail}${via}`, { cause: error })
}

export async function cloneTree(from, into) {
  mkdirSync(dirname(into), { recursive: true })
  // NOTHING SYNCHRONOUS ON THE EVENT LOOP. This was `spawnSync` and the deploy
  // guard rejected it, correctly: `bin/sync-on-event-loop-guard.mjs` forbids
  // subprocess calls in `server/` and `daemon/` because the server is
  // single-threaded, and Skip's own account of the cost is that it froze for
  // 1.2-2.0s at a time and he could not get a sentence transcribed. A 357MB
  // clone would have held the loop for every browser, every agent and the
  // voice relay. Both attempts below stay awaited for the same reason.
  //
  // A REFUSED CLONE STILL THROWS, on either spelling. The `--reflink=auto`
  // retry already copies bytes where a reflink is impossible, so a refusal
  // past it is genuine (an unreadable path, a full disk), not a spelling
  // problem -- and substituting anything further would be the silent fallback
  // this repository forbids. The partial destination goes with the instance
  // its owner removes, not from here.
  //
  // NO LOCAL CLEANUP. `materializeBuildInstance` already owns the whole
  // allocated `instanceRoot`: it catches this throw, removes that tree, and if
  // the removal itself fails it combines the original failure with the cleanup
  // failure and names the orphan path. A local `rmSync` here removed one
  // subdirectory of what the owner removes anyway, and discarded its own
  // failure in a bare `catch` — claiming the throw below reported it, which it
  // does not. Let the owner do its job.
  try {
    await execFileAsync('cp', ['-Rc', from, into])
    return
  } catch (error) {
    if (!isCloneFlagUnsupported(error)) throw cloneFailure(from, into, error, false)
    try {
      await execFileAsync('cp', ['--reflink=auto', '-RP', from, into])
      return
    } catch (retryError) {
      throw cloneFailure(from, into, retryError, true)
    }
  }
}

// Every rendered page the prior output holds, recursively: the book
// assembles nested pages (chapters/*.html), which a top-level scan misses.
function listPriorOutputPages(root, prefix = '') {
  const pages = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) pages.push(...listPriorOutputPages(root, rel))
    else if (/\.html?$/i.test(entry.name)) pages.push(rel)
  }
  return pages
}

/**
 * A directory-safe segment for the project's name.
 *
 * THE INSTANCE PATH IS NOT THE PROJECT'S NAME. Inside this tree the name is
 * only a directory segment, and a content ref can carry a `:` — every
 * classroom hand-in is `submission-<assignment>-<course>:<student>`. A colon
 * is legal in a directory and illegal to whatever parses colons as list
 * separators: measured on pic 2026-10-09, with the colon in this path every
 * submission render measured died in the theme compile, and the reason stayed
 * invisible because dart-sass answered on STDOUT, where quarto does not look —
 * `Duplicate source "/tmp/tlda-build-instance-…/submission-week3-homework-qtm285"`
 * (the load path truncated at the colon) — which reached the build record as
 * the empty `Theme file compilation failed:` every prior investigation chased.
 * The identical tree renders anywhere colon-free; this segment is the only
 * place the name enters a path a sass compile can see.
 */
function instanceDirectoryName(name) {
  return String(name).replace(/[:/\\]/g, '-')
}

async function materializeInto({ instanceRoot, name, sourceRevision, revision, lifecycle, seedProject, seedOutput, materializeLinks, changedFiles = null, priorRevision = null }) {
  const project = join(instanceRoot, instanceDirectoryName(name))
  const source = join(project, 'source')
  mkdirSync(source, { recursive: true })
  const output = join(project, 'output')
  const priorOutput = seedProject ? join(seedProject, 'output') : null

  let mark = process.hrtime.bigint()
  let clonedTrees = 0
  const carry = async (from, into) => {
    await cloneTree(from, into)
    clonedTrees += 1
  }
  if (seedOutput && priorOutput && existsSync(priorOutput)) await carry(priorOutput, output)
  else mkdirSync(output, { recursive: true })
  const seedOutputMs = since(mark)

  mark = process.hrtime.bigint()
  // The `.quarto/*` entries carry Quarto's project state across builds. Without
  // them Quarto rebuilds its crossref and target indexes from nothing every
  // time, and — because the instance is destroyed afterwards — no index ever
  // survives for anything else to read.
  //
  // Three subdirectories rather than `.quarto` itself: that directory measures
  // 450 MB on the real course, and all but 4.0 MB of it is a freeze mirror
  // Quarto repopulates from the committed `_freeze/`. Carrying the mirror would
  // cost 450 MB per project per build to move something already on disk twice.
  //
  // An entry may therefore be a PATH, and the parent IS created here now.
  // `cpSync` with `recursive` makes its own intermediate directories, which is
  // why a defensive `mkdirSync` was removed from this spot earlier; `cp -Rc`
  // does not, so `cloneTree` creates `dirname(into)` before cloning. The
  // measurement behind the old line still holds for `cpSync` — it is simply no
  // longer the mechanism in use. `renameSync` on the publish side does not
  // create parents either, which is why the equivalent line survives there.
  //
  // `_freeze` holds Quarto's executed chunk output, keyed on the source md5. It
  // is a sibling of `output/` rather than part of it — see `stageFreezeIntoRender`
  // in build-qmd.mjs — and never becomes part of the published or promoted tree.
  //
  // IT IS NOT WHAT WARMS THIS PATH, and the line that stood here said it was.
  // Quarto documents freeze as governing a global project render, while the
  // single-document `quarto render <root>` this build uses executes code
  // regardless. https://quarto.org/docs/computations/caching.html
  // Skip settled the same thing by measurement on 2026-10-02 — three identical
  // renders at 2m43s/2m35s/2m55s with all 96 chunks re-executed — and his verdict
  // was "freeze is bullshit". The per-document knitr cache below is the one that
  // decides whether R re-runs. `_freeze` is carried because it is cheap and
  // belongs to the project, not because it makes a chapter faster.
  // THE LEVEL IS THE DEFECT. These were read from `<seedProject>/<path>` and
  // written to `<project>/<path>`, one directory ABOVE the Quarto project root.
  // `_quarto.yml` lives at `<project>/source/_quarto.yml`, so Quarto writes
  // `_freeze` and `.quarto/*` under `source/`. Measured on the real course:
  // every one of these was absent at `<project>/` and present under
  // `<project>/source/` -- `_freeze` 112K, `.quarto/idx` 2.9M, `xref` 12K,
  // `cites` 4.0K -- which is why the seeding reported `caches 0ms` on every
  // build while the state it was meant to carry sat one level down.
  //
  // So each entry is taken from whichever level the prior project actually has
  // it at, and placed at the SAME relative level. That fixes the qmd case
  // without asserting anything about where a LaTeX project keeps
  // `build-cache` or `.biber-par-cache`, which were absent at both levels here
  // and about which this measurement says nothing.
  const rootForLevel = level => (level === 'source' ? source : project)
  // `output` is seeded separately above, by its own flag, so it is excluded here.
  for (const privateCache of CACHED_ITEMS.filter(item => item !== 'output')) {
    for (const relative of levelsFor(privateCache)) {
      const destinationRoot = rootForLevel(relative)
      const seed = seedProject ? join(seedProject, relative, privateCache) : null
      if (seed && existsSync(seed)) await carry(seed, join(destinationRoot, privateCache))
    }
  }
  // KNITR'S CHUNK CACHE, which none of the entries above covers. It is
  // per-document -- `<stem>_cache/` beside the document -- and opt-in via
  // `cache: true`, so it cannot be named as a fixed path. Carrying it is what
  // makes an enabled cache survive an instance that is destroyed after every
  // build. Enumerated from the prior tree rather than guessed, and only
  // directories: a stray file ending in `_cache` is not a cache.
  const priorSource = seedProject ? join(seedProject, 'source') : null
  if (priorSource && existsSync(priorSource)) {
    for (const found of chunkCacheDirectories(priorSource)) {
      await carry(join(priorSource, found), join(source, found))
    }
  }
  const seedCachesMs = since(mark)

  mark = process.hrtime.bigint()
  let fileCount = 0
  let byteCount = 0
  if (materializeLinks) {
    // qmd projects take this branch, so it is the one a chapter build uses —
    // reporting no size here would leave the case that prompted the work as the
    // one case the instrument says nothing about.
    const written = await materializeAcceptedRevision({ revision, lifecycle, destination: source })
    fileCount = written.files
    byteCount = written.bytes
  } else {
    // Batched for the same reason the link branch is: one subprocess per file
    // measured ~8.5ms on testing, so the cost was the project's file count and
    // not the edit. This branch serves non-qmd projects and had the identical
    // defect; fixing only the branch that was measured would leave it here.
    // THE SAME COMMIT THE MANIFEST CAME FROM. `revision.id` rather than `sourceRevision`,
    // because when a submission names a build tree the manifest above is that tree's and
    // these blobs must be too. Reading the manifest from one commit and the bytes from
    // another asks for paths the second commit does not have — measured, it failed on the
    // first file the closure excludes.
    // GITLINKS ARE NOT FILE BYTES, so neither the request nor the loop
    // writes one. A mode-160000 entry names a commit: the blob read returns
    // no file bytes for it — missing when that commit is absent, the commit's
    // own bytes when it is present — and the loop below would refuse the
    // build for an entry no write could satisfy. A symlink whose target
    // resolves to a gitlink still refuses loudly below; any other symlink
    // writes as-is, and the build then fails on a dangling link, which is
    // the explicit failure, not a refusal.
    const gitlinkPaths = new Set((revision.files || []).filter(entry => entry.mode === '160000').map(entry => entry.path))
    const fileEntries = (revision.files || []).filter(entry => entry.mode !== '160000')
    const blobs = await lifecycle.readRevisionFiles(
      revision.id || sourceRevision,
      fileEntries.map(entry => entry.path),
    )
    for (const entry of fileEntries) {
      const bytes = blobs.get(entry.path) ?? null
      if (!bytes) throw new Error(`submitted revision is missing ${entry.path}`)
      const destination = join(source, entry.path)
      mkdirSync(dirname(destination), { recursive: true })
      if (entry.mode === '120000') {
        const literal = bytes.toString('utf8')
        // A REQUESTED DEPENDENCY ON A GITLINK IS A LOUD FAILURE. The walk
        // above passes over gitlinks, so a link naming one would otherwise
        // land as a dangling symlink and fail wherever the build first
        // touches it. Resolve relative targets against the manifest and
        // refuse at the link, naming both ends; a target at or under a
        // gitlink path is equally unresolvable. Absolute targets keep the
        // old behavior — written as-is, the build's to judge.
        if (!literal.startsWith('/')) {
          const target = posix.normalize(posix.join(posix.dirname(entry.path), literal))
          for (let probe = target; probe && probe !== '.'; probe = probe.includes('/') ? probe.slice(0, probe.lastIndexOf('/')) : '') {
            if (gitlinkPaths.has(probe)) throw new Error(`source link ${entry.path} resolves to gitlink ${probe}`)
          }
        }
        symlinkSync(literal, destination)
      }
      else writeFileSync(destination, bytes)
      fileCount += 1
      byteCount += bytes.length
    }
  }
  // FIGURE COMPANIONS THE PRIOR RENDER ACTUALLY REFERENCES. A knitr cache
  // hit returns saved markup without executing, so the fresh render needs
  // figure bytes that exist only in the prior output. One traversal over
  // every prior page names the files those pages need; each referenced
  // figure directory is restored beside the source before rendering, where
  // the render picks its supporting files up from. Runs ONLY with seedOutput:
  // a caller that opts out of output seeding gets no companion seeding either.
  // No name is constructed: pages are enumerated, references are read, and only
  // paths that exist in the prior output are carried. Directories, not files:
  // one clone per carried tree. Never overwrites: a companion path already
  // present in the accepted source is left alone, so committed bytes always win.
  if (seedOutput && priorOutput && existsSync(priorOutput)) {
    const pages = listPriorOutputPages(priorOutput)
    if (pages.length > 0) {
      const { paths } = collectHtmlArtifactPaths(priorOutput, { mainFiles: pages })
      const dirs = new Set()
      for (const ref of paths) {
        const parts = ref.split('/')
        const at = parts.findIndex(part => part.endsWith('_files'))
        if (at < 0) continue
        dirs.add(parts.slice(0, at + 1).join('/'))
      }
      for (const dir of dirs) {
        const into = join(source, ...dir.split('/'))
        if (!existsSync(into)) await carry(join(priorOutput, ...dir.split('/')), into)
      }
    }
  }
  const writeSourceMs = since(mark)

  let staleCacheMs = 0
  let staleChunkCaches = []
  let keptChunkCaches = []
  if (Array.isArray(changedFiles) && changedFiles.length > 0) {
    mark = process.hrtime.bigint()
    // The previous built revision's bytes for the documents that hold caches,
    // so a document changed only in prose can keep its cache. One read for
    // every cache-holding document; a doc the prior revision lacks reads null
    // and clears, which is today's behavior. Without a prior revision there is
    // nothing to compare against and everything clears, also today's behavior.
    let oldDocuments = null
    if (priorRevision) {
      const cachedDocuments = []
      for (const cacheDir of chunkCacheDirectories(source)) {
        const document = chunkCacheDocument(source, cacheDir)
        if (document && !cachedDocuments.includes(document)) cachedDocuments.push(document)
      }
      if (cachedDocuments.length > 0) {
        // Best effort, like every other cache in this file: a store that
        // cannot serve the previous revision degrades to clearing (today's
        // behavior, always correct output), never to failing the render. The
        // warning names the revision so a persistent failure is findable.
        try {
          oldDocuments = new Map()
          const blobs = await lifecycle.readRevisionFiles(priorRevision, cachedDocuments)
          for (const document of cachedDocuments) {
            const bytes = blobs.get(document) ?? null
            oldDocuments.set(document, bytes == null ? null : bytes.toString('utf8'))
          }
        } catch (prefetchError) {
          console.warn(`[instance] ${name}: cannot read previous built revision ${priorRevision} for cache comparison (${prefetchError?.message || prefetchError}); clearing chunk caches`)
          oldDocuments = null
        }
      }
    }
    const stale = clearStaleChunkCaches(source, changedFiles, oldDocuments)
    staleChunkCaches = stale.cleared
    keptChunkCaches = stale.kept
    staleCacheMs = since(mark)
  }

  return {
    root: instanceRoot,
    project,
    source,
    output,
    // Counts as well as milliseconds: a slow phase and a large phase want
    // different fixes, and "13 seconds" alone cannot tell you which this is.
    timings: {
      seedOutputMs,
      seedCachesMs,
      writeSourceMs,
      staleCacheMs,
      staleChunkCaches,
      keptChunkCaches,
      totalMs: seedOutputMs + seedCachesMs + writeSourceMs + staleCacheMs,
      sourceFiles: fileCount,
      sourceBytes: byteCount,
      materializedLinks: materializeLinks,
      clonedTrees,
    },
  }
}

// Git reports project-relative paths; the closure walk does too. Both are
// normalized the same way so a stray leading `./` or `\` cannot silently miss.
function normalizeProjectPath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
}

const CHUNK_CACHE_SUFFIX = '_cache'
const DOCUMENT_EXTENSIONS = ['.qmd', '.Rmd', '.rmd', '.md', '.markdown', '.ipynb']

// Which document a `<stem>_cache/` directory belongs to, or null when no
// document of that stem is in the tree — an orphaned cache from a rename reads
// nothing, so it is left alone rather than attributed to a guess.
function chunkCacheDocument(sourceRoot, cacheDir) {
  const stem = cacheDir.slice(0, -CHUNK_CACHE_SUFFIX.length)
  for (const extension of DOCUMENT_EXTENSIONS) {
    const candidate = `${stem}${extension}`
    if (existsSync(join(sourceRoot, candidate))) return candidate
  }
  return null
}

/**
 * KNITR CHUNK CACHES A REVISION MADE STALE, and their removal.
 *
 * The caches in the instance were written by the last BUILT revision, and a
 * knitr cache hit replays saved markup without executing — its key is the
 * chunk's own code, and it cannot see a helper the chunk calls redefined in
 * another chunk or an included file. Measured 2026-10-09: `S = 1000` ->
 * `S = 100000` inside a helper in an included file, caller chunk untouched,
 * and the served Means figure kept the old draws; the two figures that DID
 * update are the two whose own chunk code had been edited that day. Reproduced
 * with plain knitr: the second render re-executes the changed chunk, the
 * caller prints the old value. So a document whose declared closure intersects
 * the change set has its cache cleared and re-executes; every other document
 * keeps its warmth, which is the point of carrying the caches at all.
 *
 * The test is the same include/asset/`source()` closure the rest of the build
 * path walks (shared/markdown-deps.mjs), and it includes the document itself.
 * Navigation links are excluded, as everywhere else — a page linking this one
 * does not change it.
 *
 * A document that is ITSELF the only intersecting change is compared, not
 * cleared outright: when every executable region (fenced code, inline code,
 * front matter, shortcodes) is byte-identical between the previous built
 * revision and this one, the edit was prose and the cache is kept. Knitr's own
 * keys would hit on that edit — they cover chunk code and options, not prose —
 * and deleting the cache first is what made every prose edit pay a full R
 * re-execution (measured 2026-10-12: a prose-only edit re-ran every chunk at
 * 53s against 48s cold). A same-document helper redefinition still clears,
 * because its code regions differ, which preserves the S=1000 case above: the
 * narrowing only ever keeps a cache whose code did not move. Anything else —
 * a dependency changed, the old bytes are missing, the comparison fails —
 * clears, which is the previous behavior.
 *
 * `oldDocuments` maps document paths to the previous built revision's text
 * (null when that revision lacks the file). Without it nothing can be proven
 * prose and everything clears.
 *
 * Returns what it cleared and what it kept; the caller reports both.
 */
export function clearStaleChunkCaches(sourceRoot, changedFiles, oldDocuments = null) {
  const changed = new Set((changedFiles || []).map(normalizeProjectPath))
  const cleared = []
  const kept = []
  for (const cacheDir of chunkCacheDirectories(sourceRoot)) {
    const document = chunkCacheDocument(sourceRoot, cacheDir)
    if (!document) continue
    const closure = scanMarkdownDependencyClosure(document, sourceRoot, { includeNavigationLinks: false })
    const hits = closure.files.filter(file => changed.has(file))
    if (hits.length === 0) continue
    if (hits.length === 1 && hits[0] === normalizeProjectPath(document) && oldDocuments) {
      const oldText = oldDocuments.has(document) ? oldDocuments.get(document) : oldDocuments.get(normalizeProjectPath(document))
      if (oldText != null) {
        let newText = null
        try {
          newText = readFileSync(join(sourceRoot, document), 'utf8')
        } catch {
          newText = null
        }
        if (newText != null && codeRegionsEqual(oldText, newText, posix.extname(document))) {
          kept.push({ document })
          continue
        }
      }
    }
    rmSync(join(sourceRoot, cacheDir), { recursive: true, force: true })
    cleared.push({ document, changed: hits[0] })
  }
  return { cleared, kept }
}

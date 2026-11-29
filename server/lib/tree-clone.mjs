import { existsSync } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, readdir, readlink, rm, symlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

/**
 * Copy a tree, reflink-first.
 *
 * The build pipeline moves whole trees in two places — the executor handing a
 * build instance to the server's staging, and publication copying that staging
 * into its swap transaction — and on a copy-on-write filesystem both copies
 * are near-free if the copy is a clone rather than a byte copy. APFS (the
 * iMac, the Mini) clones with `cp -c`; Linux clones with
 * `cp --reflink=always`, which fails fast where the filesystem cannot clone
 * so the async byte copy below — never a synchronous degraded copy inside
 * the attempt — is what pays full price.
 *
 * Fully async, including the attempt: the clone runs on the server's event
 * loop (publication) and on the executor's relay loop (staging), and a
 * synchronous subprocess there is the stall the sync-on-event-loop guard
 * exists to refuse. The attempt resolves in milliseconds whether it holds or
 * fails; only the fallback costs time, and it costs it off-loop.
 *
 * Semantics are links-verbatim on every tier: symlinks arrive as links, never
 * dereferenced — including DANGLING links, whose targets are never even
 * stat-ed. A qmd publication's static tree is links to its app twins;
 * following them would both inflate the copy and change what gets published.
 * And a thin tree can hold a link whose twin was never written (seen
 * 2026-09-29: `output/static/page-info.json` pointing at an absent app twin
 * after a failed end assembly); the clone carries it like any link, and the
 * reader that needs the target fails honestly — one file, not the build.
 *
 * No tier uses `node:fs/promises` `cp`, deliberately. Its symlink handling
 * is Node-version-dependent: with identical flags (`recursive,
 * verbatimSymlinks`) it preserves a dangling link on Node 26 and throws
 * `ENOENT stat` on the target on Node 24 (production stack, three dead
 * recovery builds). `cp -RP` and the manual copy below have no such version
 * surface: `lstat` never follows, `symlink` never resolves.
 *
 * `dest` must not exist. Both callers name a fresh path by construction, so an
 * existing `dest` is a caller bug — and `cp -R` answers one by nesting the
 * source inside it, which would publish the wrong tree in silence. Throwing
 * turns that into the loud failure it is.
 *
 * Returns `{ method, fallbackReason }`: `clone` when the reflink copy held,
 * `copy` when it fell back, with the reason so a box that never clones says
 * so rather than silently paying full price.
 */
function runCp(args) {
  return new Promise(resolve => {
    const child = spawn('cp', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('error', error => resolve({ ok: false, reason: `cp could not run: ${error.message}` }))
    child.on('close', status => resolve(status === 0
      ? { ok: true, reason: null }
      : { ok: false, reason: `cp ${args.join(' ')} exited ${status}: ${stderr.trim()}` }))
  })
}

export async function cloneTree(src, dest) {
  if (existsSync(dest)) {
    throw new Error(`cloneTree refuses to copy over an existing path: ${dest}`)
  }
  // Tier 1: the reflink attempt. `-P` on every `cp` tier: links are data,
  // never followed. `-p` on every tier: a clone keeps each file's mtime, so
  // `ensure()`'s make-like staleness (a page SVG against its DVI) reads the
  // order the files were produced in, not the order `cp` happened to copy them.
  const attemptArgs = process.platform === 'darwin'
    ? ['-cRPp', src, dest]
    : ['--reflink=always', '-RPp', src, dest]
  const attempt = await runCp(attemptArgs)
  if (attempt.ok && existsSync(dest)) return { method: 'clone', fallbackReason: null }
  // A failed tier can leave a partial `dest`, and the next `cp -RP` answers
  // an existing destination by nesting inside it — the silent wrong tree the
  // top-of-function refusal exists to prevent. Clear it between tiers.
  await rm(dest, { recursive: true, force: true }).catch(() => {})
  // Tier 2: a plain byte copy at C speed. This is the tier Fly always takes
  // (overlayfs cannot reflink); it preserves links, modes, and dangling
  // links alike, with no Node version anywhere in it.
  const plain = await runCp(['-RPp', src, dest])
  if (plain.ok && existsSync(dest)) {
    return { method: 'copy', fallbackReason: attempt.reason }
  }
  await rm(dest, { recursive: true, force: true }).catch(() => {})
  // Tier 3: no `cp` binary at all (or one that refuses). Fully manual, fully
  // async, `lstat`-driven: a symlink's target is never touched, so a
  // dangling link copies like any other.
  try {
    await copyTreeFallback(src, dest)
  } catch (error) {
    await rm(dest, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  return { method: 'copy', fallbackReason: `${attempt.reason}; then ${plain.reason}` }
}

/**
 * Copy a tree file by file, creating `dest` (which must not exist).
 *
 * The last tier of `cloneTree`, exported so the suite can pin its contract
 * directly: links verbatim, dangling links harmless, modes preserved. A
 * half-copied `dest` is removed on failure, so a retry never meets the
 * existing-destination refusal over a corpse.
 */
export async function copyTreeFallback(src, dest) {
  const stat = await lstat(src)
  if (stat.isSymbolicLink()) {
    await symlink(await readlink(src), dest)
    return
  }
  if (stat.isDirectory()) {
    await mkdir(dest)
    for (const entry of await readdir(src)) {
      await copyTreeFallback(join(src, entry), join(dest, entry))
    }
    await chmod(dest, stat.mode).catch(() => {})
    return
  }
  if (stat.isFile()) {
    await copyFile(src, dest)
    await chmod(dest, stat.mode).catch(() => {})
    await utimes(dest, stat.atime, stat.mtime)
    return
  }
  throw new Error(`copyTreeFallback refuses to copy non-file ${src}`)
}

/**
 * Merge `src`'s tree into `dest` (an existing directory), overwriting paths
 * `src` holds and leaving everything else standing.
 *
 * This is the unit-publish half of the swap: a unit carries one document's
 * bytes, and they land on the live tree without disturbing the live-only
 * remainder — manifests, decks, other units. Deletions are not its job: a
 * removed source's page lingers until the build's final full swap, which
 * replaces wholesale. Links land verbatim (targets never touched, dangling
 * harmless); files carry their modes; a file/link over a directory of the
 * same name replaces it.
 */
export async function overlayTree(src, dest) {
  for (const entry of await readdir(src)) {
    const from = join(src, entry)
    const to = join(dest, entry)
    const stat = await lstat(from)
    if (stat.isSymbolicLink()) {
      await rm(to, { recursive: true, force: true })
      await symlink(await readlink(from), to)
    } else if (stat.isFile()) {
      await rm(to, { recursive: true, force: true })
      await copyFile(from, to)
      await chmod(to, stat.mode).catch(() => {})
    } else if (stat.isDirectory()) {
      const there = await lstat(to).catch(() => null)
      if (there && !there.isDirectory()) await rm(to, { recursive: true, force: true })
      await mkdir(to, { recursive: true })
      await overlayTree(from, to)
    } else {
      throw new Error(`overlayTree refuses to overlay non-file ${from}`)
    }
  }
}

/**
 * Seed `dest` (an existing, empty directory) with hard links to `src`'s tree.
 *
 * This is the rsync delta's basis: the next transfer checksums against these
 * links, so byte-identical files never cross the wire no matter what their
 * mtimes say — and mtimes here say nothing, because every copy in the build
 * chain stamps fresh ones. rsync's own `--link-dest` cannot serve: its basis
 * match is size-and-mtime even under `--checksum`, so it would ship the whole
 * tree every build.
 *
 * Files link (same inode, shared blocks, no bytes copied); directories are
 * recreated; symlinks are re-created to the same target (never dereferenced,
 * for the same de-dupe reason as `cloneTree`). Anything else in a build tree
 * — a socket, a fifo, a device — throws rather than silently dropping, since
 * a build instance has no legitimate use for one.
 *
 * The links make the basis immutable-by-convention while seeded trees live:
 * rsync updates seeded files by rename (never `--inplace`, which would write
 * through the link into the basis), and rotation deletes whole basis trees
 * only, which orphans names while linked inodes survive in their seedings.
 */
export async function linkTree(src, dest) {
  for (const entry of await readdir(src)) {
    const from = join(src, entry)
    const to = join(dest, entry)
    const stat = await lstat(from)
    if (stat.isSymbolicLink()) {
      await symlink(await readlink(from), to)
    } else if (stat.isDirectory()) {
      await mkdir(to)
      await linkTree(from, to)
    } else if (stat.isFile()) {
      await link(from, to)
    } else {
      throw new Error(`linkTree refuses to seed non-file ${from}`)
    }
  }
}

import { existsSync } from 'node:fs'
import { cp, link, lstat, mkdir, readdir, readlink, symlink } from 'node:fs/promises'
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
 * Semantics match `cp(src, dest, { recursive: true, verbatimSymlinks: true })`
 * on every path, including the fallback: symlinks arrive as links, never
 * dereferenced. A qmd publication's static tree is links to its app twins;
 * following them would both inflate the copy and change what gets published.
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
export function cloneTree(src, dest) {
  return new Promise((resolve, reject) => {
    if (existsSync(dest)) {
      reject(new Error(`cloneTree refuses to copy over an existing path: ${dest}`))
      return
    }
    const [command, args] = process.platform === 'darwin'
      ? ['cp', ['-cRP', src, dest]]
      : ['cp', ['--reflink=always', '-RP', src, dest]]
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('error', async error => {
      try {
        await cp(src, dest, { recursive: true, verbatimSymlinks: true })
        resolve({ method: 'copy', fallbackReason: `${command} could not run: ${error.message}` })
      } catch (copyError) { reject(copyError) }
    })
    child.on('close', async status => {
      if (status === 0 && existsSync(dest)) {
        resolve({ method: 'clone', fallbackReason: null })
        return
      }
      try {
        await cp(src, dest, { recursive: true, verbatimSymlinks: true })
        resolve({
          method: 'copy',
          fallbackReason: `${command} ${args.join(' ')} exited ${status}: ${stderr.trim()}`,
        })
      } catch (copyError) { reject(copyError) }
    })
  })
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

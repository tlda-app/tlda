import { execFile } from 'node:child_process'
import { mkdir, cp, stat } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

// Copy a file or a directory tree as fs.cp does, but on macOS by clonefile(2),
// so a copy on the same APFS volume shares its blocks instead of writing them.
// Node's COPYFILE_FICLONE does not do this on macOS: libuv answers the forced
// form with ENOSYS and the plain form silently writes every byte (measured on
// the iMac, Node 22.23). Preview integration copied the 2.8 GB served tree
// twice per run that way, after every build: on 2026-11-10 that was about
// 34 GB of writes in ten minutes, and the machine ran out of memory.
//
// One `cp -c` for the whole tree, not one per file (build-artifacts.mjs
// measured 1.6 s per 185 files for the latter). A source ending in `/` copies
// its contents into the destination, merging as fs.cp does. `-L` is fs.cp's
// dereference. If cloning is not available -- another platform, another
// volume -- the copy is done by fs.cp, as before. Returns which was done.
export async function copyTree(source, destination, { dereference = false, platform = process.platform, run = execFileP } = {}) {
  if (platform === 'darwin') {
    try {
      const flags = ['-c', '-R', ...(dereference ? ['-L'] : [])]
      if ((await stat(source)).isDirectory()) {
        await mkdir(destination, { recursive: true })
        await run('/bin/cp', [...flags, `${source}/`, destination])
      } else {
        await run('/bin/cp', [...flags, source, destination])
      }
      return 'cloned'
    } catch {
      // Fall through to the plain copy, which reports its own failure.
    }
  }
  await cp(source, destination, { recursive: true, dereference })
  return 'copied'
}

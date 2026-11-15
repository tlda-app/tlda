import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

// Several open decks, Library previews, fonts, and site_libs can exceed hundreds
// of files; keep their small tag records warm without retaining artifact bytes.
const MAX_CACHED_TAGS = 4096
const tags = new Map()

/** File metadata invalidates the memo; only artifact bytes determine the ETag. */
export async function artifactContentEtag(file) {
  const path = resolve(file)
  const stat = await fs.promises.stat(path, { bigint: true })
  // Inode and ctime also distinguish atomic replacement and a rewrite that
  // preserves mtime. Nanoseconds avoid losing filesystem timestamp precision.
  const key = JSON.stringify([path, ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)])
  let pending = tags.get(key)
  if (pending) {
    tags.delete(key)
    tags.set(key, pending)
    return pending
  }
  pending = (async () => {
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(path)) hash.update(chunk)
    return `W/"sha256-${hash.digest('base64url')}"`
  })()
  tags.set(key, pending)
  if (tags.size > MAX_CACHED_TAGS) tags.delete(tags.keys().next().value)
  try {
    return await pending
  } catch (error) {
    if (tags.get(key) === pending) tags.delete(key)
    throw error
  }
}

// Keep sendFile's conditional, HEAD, and Range handling and the caller's cache
// policy. Its default size/mtime ETag would retransmit identical rebuilt files.
export async function sendArtifactFile(res, file, options = {}) {
  try {
    res.set('ETag', await artifactContentEtag(file))
  } catch (error) {
    // Missing/vanished paths and directories still belong to sendFile's existing
    // response handling; computing a validator must not turn its 404 into a 500.
    if (!['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) throw error
  }
  return res.sendFile(resolve(file), options)
}

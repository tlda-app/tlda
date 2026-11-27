import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { readStagedDaemonFile } from './config-apply-staged-daemon.mjs'

// The caller supplies deployment constants. No path lookup takes place after
// hashing: the ESM loader sees the verified buffer, including on a later call.
export async function importPinnedModule(path, sha256) {
  if (realpathSync(path) !== path) throw new Error('Expected a canonical non-symlink module: ' + path)
  const { bytes } = readStagedDaemonFile(path)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('Reviewed SHA-256 mismatch: ' + path)
  return import('data:text/javascript;base64,' + bytes.toString('base64'))
}

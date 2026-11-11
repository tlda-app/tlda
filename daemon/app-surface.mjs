import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// The app lane's generated Claude surface (CLAUDE.md and skills/), bundled by
// the guidance generator on every regeneration. Cloud app sessions install it
// at start; they cannot read this machine's files, so the server asks this
// daemon for it (GET /mcp/hosted/app-surface).
export function appSurfaceBundlePath(home = os.homedir()) {
  return path.join(home, '.tlda', 'configs-team', 'app', 'claude-surface.tar.gz')
}

export async function readAppSurface({ home = os.homedir() } = {}) {
  const file = appSurfaceBundlePath(home)
  let bytes, stat
  try {
    [bytes, stat] = await Promise.all([fs.promises.readFile(file), fs.promises.stat(file)])
  } catch (error) {
    return { ok: false, error: `no app surface bundle at ${file}: ${error.code || error.message}` }
  }
  return {
    ok: true,
    path: file,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    generatedAt: stat.mtime.toISOString(),
    base64: bytes.toString('base64'),
  }
}

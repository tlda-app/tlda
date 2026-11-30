import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

// A failed LaTeX build's instance is deleted when its worker exits, and with it
// the .aux files the failing pass read. survival-balancing failed twice on
// 2026-11-30 (12:30:46Z) reading a mangled .aux that no later build could show,
// because each later build seeded a good one. This keeps the failed instance's
// `build-cache/*.aux` so the next occurrence can be read.
//
// Bounded: at most KEEP failures in all, newest kept, and no single file over
// MAX_FILE_BYTES, so a run of failures cannot fill the disk.
export const FAILED_AUX_DIR = '.failed-build-aux'
const KEEP = 20
const MAX_FILE_BYTES = 8 * 1024 * 1024

export function retainFailedBuildAux({ projectsDir, project, revision, instanceProject, now = Date.now(), keep = KEEP, log = console.log }) {
  if (!projectsDir || !instanceProject) return null
  const buildCache = join(instanceProject, 'build-cache')
  if (!existsSync(buildCache)) return null
  const auxFiles = readdirSync(buildCache).filter(name => name.endsWith('.aux'))
  if (auxFiles.length === 0) return null
  const root = join(projectsDir, FAILED_AUX_DIR)
  const kept = join(root, `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${String(project).replace(/[^\w.-]/g, '-')}-${String(revision || 'unknown').slice(0, 12)}`)
  mkdirSync(kept, { recursive: true })
  const skipped = []
  for (const name of auxFiles) {
    const from = join(buildCache, name)
    if (statSync(from).size > MAX_FILE_BYTES) { skipped.push(name); continue }
    copyFileSync(from, join(kept, name))
  }
  const entries = readdirSync(root).sort()
  for (const old of entries.slice(0, Math.max(0, entries.length - keep))) rmSync(join(root, old), { recursive: true, force: true })
  log(`[build-worker] ${project} ${revision}: kept the failed build's build-cache .aux files (${auxFiles.length - skipped.length}) at ${kept}`
    + (skipped.length ? `; skipped as over ${MAX_FILE_BYTES} bytes: ${skipped.join(', ')}` : ''))
  return kept
}

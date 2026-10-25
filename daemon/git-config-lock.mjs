import { lstat, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'

export const GIT_CONFIG_LOCK_STALE_MS = 5 * 60_000

async function hasLiveGitInDirectory(sourceDir, execFile) {
  if (process.platform !== 'darwin') return false
  let stdout
  try {
    ;({ stdout } = await execFile('/usr/sbin/lsof', ['-a', '-c', 'git', '-d', 'cwd', '-Fn'],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 }))
  } catch (error) {
    if (error.code === 1 && !String(error.stdout || '').trim() && !String(error.stderr || '').trim()) return false
    return null // An unreadable process probe cannot authorize reclaim.
  }
  const directory = await realpath(sourceDir)
  return stdout.split('\n').some(line => line === `n${directory}`)
}

// Git writes configuration bytes, not a PID, into config.lock. Reclaim only
// the approved aged-file case, preserving fresh, active and changing locks.
export async function recoverGitConfigLock({ sourceDir, execFile, log, now = Date.now, hasLiveGit = hasLiveGitInDirectory }) {
  const { stdout } = await execFile('git', ['rev-parse', '--git-path', 'config'], { cwd: sourceDir, encoding: 'utf8' })
  const config = stdout.trim()
  if (!config) throw new Error('Git did not identify its config path')
  const lockPath = `${path.resolve(sourceDir, config)}.lock`
  let before
  try { before = await lstat(lockPath) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  const ageMs = now() - before.mtimeMs
  if (!before.isFile() || ageMs < GIT_CONFIG_LOCK_STALE_MS) return
  if (await hasLiveGit(sourceDir, execFile) !== false) return
  let current
  try { current = await lstat(lockPath) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino
    || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs || current.size !== before.size) return
  try { await unlink(lockPath) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  log.warn(`Reclaimed stale Git configuration lock ${lockPath}, age ${Math.floor(ageMs / 1000)} seconds`)
}

import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repo, fingerprint, installed, sessionEnv } from './session.mjs'

// Includes checkout, node_modules, build products, npm and node-gyp caches.
const DISK_CAP = 6 * 1024 ** 3
export async function install(root, { launch = spawn, measure = diskBytes, timeoutMs = 600_000, pollMs = 2000 } = {}) {
  if (installed(root)) { console.log('Frozen dependencies already prepared.'); return 0 }
  if (measure(root) >= DISK_CAP) throw new Error('6 GiB checkout budget exhausted before installation')
  const env = sessionEnv(root)
  const expected = fingerprint(root)
  const child = launch('npm', ['ci', '--foreground-scripts', '--no-audit', '--no-fund'], {
    cwd: root, env, stdio: 'inherit', detached: true,
  })
  let reason = null
  const stop = message => {
    if (reason) return
    reason = message
    // Only this install's new process group; include lifecycle grandchildren.
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
  }
  const timer = setTimeout(() => stop('600 second installation budget exceeded'), timeoutMs)
  const poll = setInterval(() => {
    try { if (measure(root) >= DISK_CAP) stop('6 GiB checkout budget exceeded') } catch { stop('Cannot measure checkout disk usage') }
  }, pollMs)
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code) => resolve(code ?? 1))
    })
    if (reason) throw new Error(reason)
    if (code === 0) {
      if (measure(root) >= DISK_CAP) throw new Error('6 GiB checkout budget exceeded')
      if (fingerprint(root) !== expected) throw new Error('Dependency inputs changed during installation')
      writeFileSync(join(root, 'node_modules/.codex-install-receipt'), expected)
    }
    return code
  } finally { clearTimeout(timer); clearInterval(poll) }
}
function diskBytes(root) {
  const result = spawnSync('du', ['-sk', root], { encoding: 'utf8', timeout: 10_000 })
  const bytes = Number.parseInt(result.stdout, 10) * 1024
  if (!Number.isFinite(bytes)) throw new Error('Cannot measure checkout disk usage')
  return bytes
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await install(repo)

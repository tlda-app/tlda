import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repo, fingerprint, installed, sessionEnv } from './session.mjs'
import { ensureRuntime as prepareRuntime, runtimeNpmCli } from './runtime.mjs'

// Includes checkout, node_modules, build products, npm and node-gyp caches.
const DISK_CAP = 6 * 1024 ** 3
export async function install(root, { launch = spawn, ensureRuntime = prepareRuntime, measure = diskBytes, timeoutMs = 600_000, pollMs = 2000,
  terminate = child => process.kill(-child.pid, 'SIGKILL'),
} = {}) {
  if (installed(root)) { console.log('Frozen dependencies already prepared.'); return 0 }
  if (measure(root) >= DISK_CAP) throw new Error('6 GiB checkout budget exhausted before installation')
  // Refuse checkout dotenv/config conflicts before downloading any tools.
  sessionEnv(root)
  const deadline = Date.now() + timeoutMs
  const runBounded = async (command, args) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('600 second installation budget exceeded')
    if (measure(root) >= DISK_CAP) throw new Error('6 GiB checkout budget exhausted before installation phase')
    const child = launch(command, args, { cwd: root, env: sessionEnv(root), stdio: 'inherit', detached: true })
    let reason = null
    const stop = message => {
      if (reason) return
      reason = message
      // Only this phase's new process group, including lifecycle grandchildren.
      try { terminate(child) } catch { /* already exited */ }
    }
    const timer = setTimeout(() => stop('600 second installation budget exceeded'), remaining)
    const poll = setInterval(() => {
      try { if (measure(root) >= DISK_CAP) stop('6 GiB checkout budget exceeded') } catch { stop('Cannot measure checkout disk usage') }
    }, pollMs)
    try {
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', code => resolve(code ?? 1))
      })
      if (reason) throw new Error(reason)
      if (measure(root) >= DISK_CAP) throw new Error('6 GiB checkout budget exceeded')
      return code
    } finally { clearTimeout(timer); clearInterval(poll) }
  }
  const runtime = await ensureRuntime(root, { runBounded })
  const expected = fingerprint(root)
  const code = await runBounded(runtime.node, [runtimeNpmCli(root), 'ci', '--foreground-scripts', '--no-audit', '--no-fund'])
  if (code === 0) {
    if (fingerprint(root) !== expected) throw new Error('Dependency inputs changed during installation')
    writeFileSync(join(root, 'node_modules/.codex-install-receipt'), expected)
  }
  return code
}
function diskBytes(root) {
  const result = spawnSync('du', ['-sk', root], { encoding: 'utf8', timeout: 10_000 })
  const bytes = Number.parseInt(result.stdout, 10) * 1024
  if (!Number.isFinite(bytes)) throw new Error('Cannot measure checkout disk usage')
  return bytes
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await install(repo)

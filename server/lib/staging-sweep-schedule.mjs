// The build executor sweeps its own orphaned staging, on a schedule.
//
// Every worker's TMPDIR is the executor's rsync-instances module, so whatever
// a build leaves when it is killed (an R or biber temp dir, a half-built
// instance) stays there: no handler in the killed process runs. The rule for
// removing such trees already exists and is careful
// (`bin/reclaim-build-caches.mjs --staging`): only trees idle for six hours,
// nothing while the executor or the server reports live work, nothing a
// process holds open, each rechecked before removal. It was run by hand only.
// This runs it from the executor: once shortly after start, then hourly.
//
// The executor knows its own port; the server's address arrives with each
// job, so a sweep waits until a job has named it. A box that has built
// nothing has nothing to sweep.
//
// Off the executor's path and never fatal: the sweep is a separate process,
// one at a time, and its failure is logged, not raised.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'reclaim-build-caches.mjs')
const HOUR_MS = 60 * 60 * 1000

export function createStagingSweep({
  executorRoot,
  executorPort,
  // The server's projects directory, when the executor shares its disk. Then
  // each sweep also runs the workspace rule (rule 1): a workspace whose
  // project is gone or archived, or idle for `idleDays`. Unset, it does not
  // run: without the server's records every workspace would look live.
  projectsDir = null,
  idleDays = 7,
  spawnProcess = spawn,
  log = console.error,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  firstDelayMs = 10 * 60 * 1000,
  intervalMs = HOUR_MS,
  script = SCRIPT,
}) {
  let serverOrigin = null
  let running = null
  let timer = null

  function noteServer(url) {
    try { serverOrigin = new URL(url).origin } catch { /* a job without a usable server address changes nothing */ }
  }

  function sweep() {
    if (!serverOrigin) {
      log('[staging-sweep] skipped: no job has named the server yet')
      return null
    }
    if (running) {
      log('[staging-sweep] skipped: the previous sweep is still running')
      return null
    }
    const runs = [[script,
      '--executor-cache', executorRoot, '--staging',
      '--executor-url', `http://127.0.0.1:${executorPort}`, '--server-url', serverOrigin,
      '--apply']]
    if (projectsDir) runs.push([script, '--executor-cache', executorRoot, '--projects', projectsDir, '--idle-days', String(idleDays), '--apply'])
    return next(runs)
  }

  // One reclaim at a time: the workspace rule starts when the staging sweep
  // has exited, whatever its outcome.
  function next(runs) {
    const args = runs.shift()
    if (!args) { running = null; return null }
    const label = args.includes('--staging') ? 'staging-sweep' : 'workspace-reclaim'
    let child
    try {
      child = spawnProcess(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] })
    } catch (error) {
      log(`[${label}] did not start: ${error?.message || error}`)
      return next(runs)
    }
    running = child
    let done = false
    const finish = () => { if (!done) { done = true; next(runs) } }
    child.on('error', error => { log(`[${label}] did not start: ${error?.message || error}`); finish() })
    child.on('exit', (code, signal) => {
      if (code || signal) log(`[${label}] ${signal ? `was killed by ${signal}` : `exited with code ${code}`}`)
      finish()
    })
    return child
  }

  function schedule(delay) {
    timer = setTimer(() => { sweep(); schedule(intervalMs) }, delay)
    timer?.unref?.()
  }

  return {
    noteServer,
    sweep,
    start() { if (!timer) schedule(firstDelayMs) },
    stop() { if (timer) clearTimer(timer); timer = null },
  }
}

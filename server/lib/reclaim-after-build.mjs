// Reclaim one project's retained artifacts after a completed build, by the rule
// `bin/reclaim-build-caches.mjs` states: keep the selected, the newest and
// anything retained within the last 7 days, remove the rest.
//
// OFF THE BUILD'S PATH. The queue settles a row when its worker exits, so work
// done in the worker before exiting delays the next build. This starts the
// reclaim as a detached process and returns; its output goes to the worker's
// own stdout and stderr, which the executor (or the server's fork) already
// logs, and it outlives the worker.
//
// NEVER FATAL. The build has published and recorded its result by the time
// this runs. A reclaim that cannot start, or that exits non-zero, is logged
// with its project; neither reaches the build.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactStoreDir } from './build-artifacts.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'reclaim-build-caches.mjs')

export function reclaimAfterBuild({ project, storeRoot, spawnProcess = spawn, log = console.error }) {
  try {
    // Most formats retain nothing, and a process per build would find nothing.
    if (!existsSync(artifactStoreDir(project, storeRoot))) return null
    const child = spawnProcess(process.execPath, [SCRIPT, '--executor-cache', storeRoot, '--project', project, '--apply', '--list'], {
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    child.on('error', error => log(`[reclaim] ${project}: retained-artifact reclaim did not start: ${error?.message || error}`))
    // Heard only while this process lives; the reclaim reports its own exit
    // code for the usual case, where the worker has already gone.
    child.on('exit', (code, signal) => {
      if (code || signal) log(`[reclaim] ${project}: retained-artifact reclaim ${signal ? `was killed by ${signal}` : `exited with code ${code}`}`)
    })
    child.unref()
    return child
  } catch (error) {
    log(`[reclaim] ${project}: retained-artifact reclaim did not start: ${error?.message || error}`)
    return null
  }
}

// Evict retained artifacts after a completed build, by the rule
// `bin/reclaim-build-caches.mjs` states: keep the selected and the newest,
// remove the rest. Every project in
// the store is judged, not only the one that built: a project that stops
// building would otherwise keep every old build it ever retained.
// The same command reclaims shared renv libraries unused for 7 days. Their
// root follows the render environment, which can differ from storeRoot for
// a worker forked directly by the server.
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
import { renvCacheRoot } from './build-renv.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'reclaim-build-caches.mjs')

export function reclaimAfterBuild({ project, storeRoot, renvRoot = renvCacheRoot(), spawnProcess = spawn, log = console.error }) {
  try {
    // A store nothing has retained into has nothing to evict, and says where
    // it looked, so a store root that is not where builds retain shows here.
    const store = join(storeRoot, '.build-artifacts')
    if (!existsSync(store) && !existsSync(renvRoot)) {
      log(`[reclaim] ${project}: nothing to evict, no retained-artifact store at ${store} or renv cache at ${renvRoot}`)
      return null
    }
    const child = spawnProcess(process.execPath, [SCRIPT, '--executor-cache', storeRoot,
      '--renv-cache', renvRoot, '--apply', '--list'], {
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

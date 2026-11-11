import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import lockfile from 'proper-lockfile'
import { childFailureDetail, streamChildOutput } from './child-output.mjs'

const execFileAsync = promisify(execFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const RENV_LOCK_OPTIONS = { realpath: false, stale: 120000, update: 15000 }
export const renvCacheRoot = (env = process.env) =>
  join(env.TLDA_BUILD_EXECUTOR_ROOT || join(homedir(), '.cache', 'tlda-build-executor'), 'renv-libraries')
const restoreScript = `
sources <- .libPaths()
if (file.exists("renv/activate.R")) source("renv/activate.R") else renv::load(project=getwd())
locked <- renv::lockfile_read("renv.lock")$Packages
installed <- installed.packages(lib.loc=sources)
available <- intersect(names(locked), rownames(installed))
matching <- Filter(function(package) identical(unname(installed[package, "Version"]), locked[[package]]$Version), available)
if (length(matching)) renv::hydrate(packages=matching, sources=sources, prompt=FALSE)
renv::restore(prompt=FALSE)
`

// Build instances are disposable; a renv library keyed by their source path
// is always cold. Keep the library beside the executor's other private caches.
// A changed lockfile gets a separate library, so concurrent revisions never
// restore over the packages a running render is using.
export async function prepareRenvEnvironment({
  projectDir, name, log = console.log, env = process.env,
  cacheRoot = renvCacheRoot(env),
  run = execFileAsync,
}) {
  let bytes
  try { bytes = await readFile(join(projectDir, 'renv.lock')) } catch (error) {
    if (error.code === 'ENOENT') return env
    throw error
  }
  const manifest = JSON.parse(bytes)
  const configured = env.QUARTO_R
  const rscript = configured
    ? (existsSync(configured) && statSync(configured).isFile() ? configured : join(configured, 'Rscript'))
    : 'Rscript'
  const probe = await run(rscript, ['--vanilla', '-e',
    'cat(as.character(getRversion()), R.version$platform, R.home("bin"), sep="\\n")'], { env })
  const [version, platform, bin] = probe.stdout.trim().split(/\r?\n/)
  if (!version || !platform || !bin) throw new Error(`[renv] ${name}: ${rscript} returned an incomplete R identity`)
  const required = manifest.R?.Version
  if (required) {
    const actualParts = version.split('.').map(Number)
    const requiredParts = required.split('.').map(Number)
    if (actualParts[0] !== requiredParts[0] || actualParts[1] !== requiredParts[1]
      || (actualParts[2] || 0) < (requiredParts[2] || 0)) {
      throw new Error(`[renv] ${name}: renv.lock records R ${required}, but ${rscript} is R ${version} (${platform}); packages were not restored with this incompatible runtime`)
    }
  }
  const key = digest(bytes)
  const library = join(cacheRoot, digest(`${key}\n${version}\n${platform}`))
  const ready = join(library, '.tlda-restored')
  const renderEnv = { ...env, QUARTO_R: bin, RENV_PATHS_LIBRARY: library }
  await mkdir(cacheRoot, { recursive: true })
  const release = await lockfile.lock(library, { ...RENV_LOCK_OPTIONS,
    retries: { retries: 1800, minTimeout: 1000, maxTimeout: 2000 } })
  try {
    // Reclaim takes this same lock. Recreate only after acquiring it, so a
    // removal between lookup and lock acquisition is an ordinary cold restore.
    await mkdir(library, { recursive: true })
    if (!existsSync(ready)) {
      log(`[renv] ${name}: restoring lockfile ${key.slice(0, 12)} with R ${version}`)
      // Seed only matching installed versions; restore still reconciles their
      // complete records against the lock before this library becomes ready.
      const running = run(join(bin, 'Rscript'), ['--vanilla', '-e', restoreScript],
      { cwd: projectDir, env: renderEnv, maxBuffer: 32 * 1024 * 1024 })
      const detach = streamChildOutput(running.child, name)
      try {
        await running
      } catch (error) {
        throw new Error(`[renv] ${name}: restoring lockfile ${key.slice(0, 12)} with R ${version} ${childFailureDetail(error)}`, { cause: error })
      } finally {
        detach()
      }
      await writeFile(ready, `${key}\n`)
    } else {
      log(`[renv] ${name}: reusing lockfile ${key.slice(0, 12)} with R ${version}`)
    }
    const now = new Date()
    await utimes(library, now, now)
  } finally {
    await release()
  }
  return renderEnv
}

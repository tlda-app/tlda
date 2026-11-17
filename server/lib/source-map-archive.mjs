// Source maps for every client build a profile may have been recorded against.
//
// A retained browser profile names minified functions at bundle positions. It
// is readable only with the map of the exact build that produced it, and a
// deploy replaces dist/ — including its maps — with the next build's. So before
// a server starts serving its dist, `archiveServedSourceMaps` copies that
// build's maps into an archive directory named by the build's git sha, with a
// manifest that maps each hashed bundle to its map and both to their SHA-256.
//
//   <archiveDir>/<sha40>/manifest.json
//   <archiveDir>/<sha40>/<asset>.js.map
//
// The archive is pruned conservatively, and never by time. A build's maps are
// deleted only when the client evidence store has finished scanning, NO retained
// evidence of either audience is unattributed (`nosha`: an old client that did
// not say which build it ran), no legacy evidence remains (the pre-store
// `client-profiles/` windows, `client.log*`, `client-profile.jsonl`, which carry
// no build in their names), and no retained file names the build's sha. A
// stale tab can run a build for days after the server stopped serving it, so
// when the server last served a build says nothing about whether a record needs
// its map. A build whose manifest cannot be read is never deleted; it is listed.

import { createHash } from 'node:crypto'
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

async function sha256File(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

// Manifests locate candidates; their recorded hashes do not prove that the
// files still contain those bytes. Verify a candidate before sharing its inode.
async function archivedMapCandidates(archiveDir) {
  const candidates = new Map()
  for (const sha of await readdir(archiveDir)) {
    if (!/^[a-f\d]{40}$/.test(sha)) continue
    let manifest
    try { manifest = JSON.parse(await readFile(join(archiveDir, sha, 'manifest.json'), 'utf8')) } catch { continue }
    for (const asset of Object.values(manifest?.assets || {})) {
      const { map, mapSha256 } = asset || {}
      if (typeof map !== 'string' || basename(map) !== map || !map.endsWith('.js.map') || !/^[a-f\d]{64}$/.test(mapSha256)) continue
      const paths = candidates.get(mapSha256) || []
      paths.push(join(archiveDir, sha, map))
      candidates.set(mapSha256, paths)
    }
  }
  return candidates
}

// Evidence collection must not keep the app unavailable if the filesystem
// stops responding. Share one startup deadline across all asset requests.
export function createSourceMapArchiveGate(archiveReady, { maxWaitMs = 3000, onTimeout }) {
  const startedAt = performance.now()
  let complete = false
  let reported = false
  let timer
  const ready = Promise.race([
    archiveReady.then(() => { complete = true; return true }),
    new Promise(resolve => {
      timer = setTimeout(() => resolve(false), maxWaitMs)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
  return async (req, res, next) => {
    const archived = await ready
    if (!archived && !complete && !reported) {
      reported = true
      onTimeout({ elapsedMs: Math.round(performance.now() - startedAt), maxWaitMs })
    }
    next()
  }
}

/**
 * Archive maps, sharing verified identical archived bytes across builds.
 * First occurrences are independent copies of served assets. Idempotent per sha: the files
 * already archived are kept, and `lastServedAt` is refreshed.
 *
 * @param {object} options
 * @param {string} options.distDir      the dist directory about to be served
 * @param {string} options.archiveDir   where archived builds live
 * @param {string|null} options.buildSha  40-hex git sha of the served build
 * @param {boolean} [options.dirty]
 * @param {() => Date} [options.now]
 * @returns {Promise<{sha: string|null, archived: number, alreadyPresent: number, maps: number, skipped: string|null}>}
 */
export async function archiveServedSourceMaps({ distDir, archiveDir, buildSha, dirty = false, now = () => new Date() }) {
  if (!buildSha || !/^[a-f\d]{40}$/.test(buildSha)) {
    return { sha: null, archived: 0, alreadyPresent: 0, maps: 0, skipped: `build sha ${JSON.stringify(buildSha)} is not a 40-hex git sha; maps not archived` }
  }
  const assetsDir = join(distDir, 'assets')
  let names
  try {
    names = await readdir(assetsDir)
  } catch (error) {
    return { sha: buildSha, archived: 0, alreadyPresent: 0, maps: 0, skipped: `cannot list ${assetsDir}: ${error.message}` }
  }
  const maps = names.filter(n => n.endsWith('.js.map'))
  const target = join(archiveDir, buildSha)
  await mkdir(target, { recursive: true })
  const manifestPath = join(target, 'manifest.json')
  let manifest = null
  try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) } catch { manifest = null }
  const assets = { ...(manifest?.assets || {}) }
  const candidates = await archivedMapCandidates(archiveDir)
  let archived = 0
  let alreadyPresent = 0
  for (const map of maps) {
    const bundle = map.slice(0, -'.map'.length)
    const dest = join(target, map)
    const present = await stat(dest).then(() => true, () => false)
    if (present && assets[bundle]) { alreadyPresent += 1; continue }
    // Read once so the recorded hash and copied bytes agree even if dist is
    // replaced during capture. Never link to the mutable served assets.
    const bytes = await readFile(join(assetsDir, map))
    const mapSha256 = createHash('sha256').update(bytes).digest('hex')
    const temp = `${dest}.partial`
    // A previous crash may have left a linked partial. Unlink it before any
    // write, otherwise overwriting it would corrupt an older build's map.
    await rm(temp, { force: true })
    let reused = false
    for (const candidate of candidates.get(mapSha256) || []) {
      if (candidate === dest) continue
      try {
        if (!(await lstat(candidate)).isFile() || await sha256File(candidate) !== mapSha256) continue
        await link(candidate, temp)
        reused = true
        break
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    if (!reused) await writeFile(temp, bytes, { flag: 'wx' })
    await rename(temp, dest)
    candidates.set(mapSha256, [dest, ...(candidates.get(mapSha256) || [])])
    const bundlePath = join(assetsDir, bundle)
    assets[bundle] = {
      map,
      mapSha256,
      bundleSha256: await stat(bundlePath).then(() => sha256File(bundlePath), () => null),
    }
    archived += 1
  }
  const next = {
    version: 1,
    sha: buildSha,
    dirty: !!dirty,
    firstServedAt: manifest?.firstServedAt || now().toISOString(),
    lastServedAt: now().toISOString(),
    assets,
  }
  await writeFile(`${manifestPath}.partial`, `${JSON.stringify(next, null, 2)}\n`)
  await rename(`${manifestPath}.partial`, manifestPath)
  return { sha: buildSha, archived, alreadyPresent, maps: maps.length, skipped: null }
}

/**
 * Delete archived builds no retained evidence can refer to. Returns what was
 * kept and why, so retention is stated exactly.
 *
 * @param {object} options
 * @param {string} options.archiveDir
 * @param {{shortShas: Set<string>, unattributed: number, complete: boolean}} options.references
 *   from clientEvidence.references()
 * @param {string[]} [options.legacyEvidence]  paths of pre-store evidence (directories or files);
 *   any that exists and is non-empty blocks all deletion
 * @param {string|null} [options.currentSha]  never deleted
 */
export async function pruneSourceMapArchive({ archiveDir, references, legacyEvidence = [], currentSha = null }) {
  const result = { kept: [], deleted: [], unknownProvenance: [], blockedBy: [] }
  if (!references?.complete) result.blockedBy.push('client evidence scan not complete')
  if (references?.unattributed > 0) result.blockedBy.push(`${references.unattributed} retained evidence file(s) name no build`)
  for (const path of legacyEvidence) {
    const present = await stat(path).then(async s => (s.isDirectory() ? (await readdir(path)).length > 0 : s.size > 0), () => false)
    if (present) result.blockedBy.push(`legacy evidence present at ${path}`)
  }
  let entries
  try { entries = await readdir(archiveDir) } catch (error) {
    if (error.code === 'ENOENT') return result
    throw error
  }
  for (const sha of entries) {
    if (!/^[a-f\d]{40}$/.test(sha)) continue
    try { JSON.parse(await readFile(join(archiveDir, sha, 'manifest.json'), 'utf8')) } catch {
      result.unknownProvenance.push(sha)
      continue
    }
    const reasons = [...result.blockedBy]
    if (sha === currentSha) reasons.push('currently served')
    if (references?.shortShas?.has(sha.slice(0, 9))) reasons.push('named by retained evidence')
    if (reasons.length) { result.kept.push({ sha, reasons }); continue }
    await rm(join(archiveDir, sha), { recursive: true, force: true })
    result.deleted.push(sha)
  }
  return result
}

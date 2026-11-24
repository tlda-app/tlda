/**
 * Data source abstraction for MCP server.
 *
 * When a remote server is configured: fetches doc assets from the server over
 * HTTP. Otherwise: reads from PROJECT_ROOT/server/projects.
 *
 * Provides both sync (from cache/disk) and async (fetch + cache) APIs.
 * Call ensureProject(projectName) at the start of tool handlers to pre-fetch.
 */

import fs from 'fs'
import path from 'path'
import { resolveToken } from './resolve-token.mjs'
import { resolveAsset } from '../shared/doc-assets.mjs'
import { projectTargets } from '../shared/root-lookup.mjs'

let projectRoot = null
let serverUrl = null
const TLDA_TOKEN = resolveToken()
const authHeaders = TLDA_TOKEN ? { 'Authorization': `Bearer ${TLDA_TOKEN}` } : {}

// In-memory cache: projectName → { filename → { data, fetchedAt } }
const cache = new Map()
const CACHE_TTL = {
  'lookup.json': 30_000,       // 30s — changes on rebuild
  'macros.json': 300_000,      // 5min — rarely changes
  'proof-info.json': 300_000,  // 5min
  'page-info.json': 300_000,   // 5min
  'search-index.json': 300_000, // 5min
  'manifest.json': 30_000,    // 30s
}
const DEFAULT_TTL = 60_000 // 1min for unknown files

export function initDataSource(root, server) {
  projectRoot = root
  serverUrl = server || null
  cache.clear()
}

export function isRemote() {
  return !!serverUrl
}

/**
 * Get the local path for a doc file. Returns null if remote-only.
 * Resolves files from server/projects/{name}/output/.
 */
export function localPath(projectName, filename) {
  if (!projectRoot) return null
  // resolveAsset (shared with the server route) applies the bare->texBase alias
  // for metadata files like lookup.json, so disk mode resolves the same file
  // the server serves over HTTP.
  const projectsDir = path.join(projectRoot, 'server', 'projects')
  const resolved = resolveAsset(projectsDir, projectName, filename)
  if (resolved) return resolved
  return path.join(projectsDir, projectName, 'output', filename) // default for new files
}

/**
 * Get the local doc directory path. Returns null if remote-only.
 * Resolves directories from server/projects/{name}/output/.
 */
export function localProjectDir(projectName) {
  if (!projectRoot) return null
  const serverDir = path.join(projectRoot, 'server', 'projects', projectName, 'output')
  return serverDir
}

/**
 * Read a JSON file for a doc. Sync — reads from disk or cache.
 * Returns parsed JSON or null.
 */
export function readJsonSync(projectName, filename) {
  // Check cache first (used for both remote and local)
  const cached = getCached(projectName, filename)
  if (cached !== undefined) return cached

  if (serverUrl) {
    // Remote mode: must pre-fetch with ensureJson()
    return null
  }

  // Local mode: read from disk with mtime caching
  return readJsonFromDisk(projectName, filename)
}

/**
 * Read a JSON file, fetching from server if needed. Async.
 */
export async function readJson(projectName, filename) {
  // Check cache
  const cached = getCached(projectName, filename)
  if (cached !== undefined) return cached

  if (serverUrl) {
    return await fetchJson(projectName, filename)
  }

  return readJsonFromDisk(projectName, filename)
}

/**
 * Read the manifest. Sync from cache/disk, async for remote.
 */
export function readManifestSync() {
  if (serverUrl) {
    const cached = getCached('_root', 'manifest.json')
    if (cached !== undefined) return cached
    return null
  }

  const manifestPath = path.join(projectRoot, 'public', 'docs', 'manifest.json')
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return buildManifestFromProjects()
  }
}

export async function readManifest() {
  if (serverUrl) {
    const cached = getCached('_root', 'manifest.json')
    if (cached !== undefined) return cached

    let res
    try {
      res = await fetch(`${serverUrl}/docs/manifest.json`, { headers: authHeaders })
    } catch (e) {
      throw new Error(`manifest fetch failed on ${serverUrl}: ${e.message}`)
    }
    if (!res.ok) {
      throw new Error(`manifest fetch failed on ${serverUrl}: HTTP ${res.status}`)
    }
    const data = await res.json()
    setCache('_root', 'manifest.json', data)
    return data
  }

  return readManifestSync()
}

/**
 * Read a text file (e.g. SVG) for a doc. Sync only (no HTTP fetch for SVGs).
 * For remote mode, SVGs should be pre-fetched or accessed differently.
 */
export function readTextSync(projectName, filename) {
  const cached = getCached(projectName, filename)
  if (cached !== undefined) return cached

  if (serverUrl) return null

  const filePath = localPath(projectName, filename)
  if (!filePath) return null
  try {
    const data = fs.readFileSync(filePath, 'utf8')
    setCache(projectName, filename, data)
    return data
  } catch {
    return null
  }
}

/**
 * Read a text file, fetching from server if needed. Async.
 */
export async function readText(projectName, filename) {
  const cached = getCached(projectName, filename)
  if (cached !== undefined) return cached

  if (serverUrl) {
    try {
      const res = await fetch(`${serverUrl}/docs/${projectName}/${filename}`, { headers: authHeaders })
      if (!res.ok) return null
      const data = await res.text()
      setCache(projectName, filename, data)
      return data
    } catch {
      return null
    }
  }

  return readTextSync(projectName, filename)
}

/**
 * Pre-fetch commonly needed files for a doc. Call at start of tool handlers.
 */
export async function ensureProject(projectName) {
  if (!serverUrl) return // disk mode — no pre-fetch needed

  // Warm every target's lookup and source map so the sync readers resolve in
  // remote mode, plus the target list itself, which has no cache entry of
  // its own.
  const targets = await fetchProjectTargets(projectName)
  await Promise.all([
    ...(targets
      ? targets.flatMap(t => [
        readJson(projectName, `${t.texBase}-lookup.json`),
        readJson(projectName, `${t.texBase}-source-map.json`),
      ])
      : [readJson(projectName, 'lookup.json'), readJson(projectName, 'source-map.json')]),
    readManifest(),
  ])
}

// ---- Multi-target lookups ----

// Target lists warmed from the project record (remote mode only; disk mode
// reads project.json directly). Same TTL discipline as the lookup cache.
const targetsCache = new Map()
const TARGETS_TTL = 30_000

function getCachedTargets(projectName) {
  const entry = targetsCache.get(projectName)
  if (!entry) return undefined
  if (Date.now() - entry.fetchedAt > TARGETS_TTL) {
    targetsCache.delete(projectName)
    return undefined
  }
  return entry.targets
}

function setCachedTargets(projectName, targets) {
  targetsCache.set(projectName, { targets, fetchedAt: Date.now() })
}

function readTargetsFromDisk(projectName) {
  if (!projectRoot) return null
  try {
    const proj = JSON.parse(fs.readFileSync(path.join(projectRoot, 'server', 'projects', projectName, 'project.json'), 'utf8'))
    return projectTargets(proj)
  } catch {
    return null
  }
}

async function fetchProjectTargets(projectName) {
  const cached = getCachedTargets(projectName)
  if (cached !== undefined) return cached
  let targets = null
  try {
    const res = await fetch(`${serverUrl}/api/projects/${encodeURIComponent(projectName)}`, { headers: authHeaders })
    if (res.ok) targets = projectTargets(await res.json())
  } catch {
    targets = null
  }
  setCachedTargets(projectName, targets)
  return targets
}

/**
 * A project's build targets in recorded order, primary first, or null when
 * the record carries none (legacy path: one bare lookup read, as before).
 */
export function readProjectTargetsSync(projectName) {
  if (serverUrl) return getCachedTargets(projectName) ?? null
  return readTargetsFromDisk(projectName)
}

export async function readProjectTargets(projectName) {
  if (serverUrl) return fetchProjectTargets(projectName)
  return readTargetsFromDisk(projectName)
}

/**
 * Every target's lookup for line resolution, in target order:
 * { multi, entries: [{ texBase, mainFile, pages, lookup }] }. `multi` is
 * true when more than one target was consulted, which is when failure
 * messages name what was checked. Without recorded targets this is the one
 * legacy bare-lookup read.
 */
export function readLookupsSync(projectName) {
  const targets = readProjectTargetsSync(projectName)
  if (!targets) {
    return { multi: false, entries: [{ texBase: null, mainFile: null, pages: 0, lookup: readJsonSync(projectName, 'lookup.json') }] }
  }
  return {
    multi: targets.length > 1,
    entries: targets.map(t => ({ ...t, lookup: readJsonSync(projectName, `${t.texBase}-lookup.json`) })),
  }
}

export async function readLookups(projectName) {
  const targets = serverUrl ? await fetchProjectTargets(projectName) : readTargetsFromDisk(projectName)
  if (!targets) {
    return { multi: false, entries: [{ texBase: null, mainFile: null, pages: 0, lookup: await readJson(projectName, 'lookup.json') }] }
  }
  const lookups = await Promise.all(targets.map(t => readJson(projectName, `${t.texBase}-lookup.json`)))
  return { multi: targets.length > 1, entries: targets.map((t, i) => ({ ...t, lookup: lookups[i] })) }
}

/**
 * Every target's source map for label resolution, in target order:
 * [{ texBase, map }]. Without recorded targets this is the one legacy
 * bare source-map read.
 */
export function readSourceMapsSync(projectName) {
  const targets = readProjectTargetsSync(projectName)
  if (!targets) return [{ texBase: null, map: readJsonSync(projectName, 'source-map.json') }]
  return targets.map(t => ({ texBase: t.texBase, map: readJsonSync(projectName, `${t.texBase}-source-map.json`) }))
}

export async function readSourceMaps(projectName) {
  const targets = serverUrl ? await fetchProjectTargets(projectName) : readTargetsFromDisk(projectName)
  if (!targets) return [{ texBase: null, map: await readJson(projectName, 'source-map.json') }]
  const maps = await Promise.all(targets.map(t => readJson(projectName, `${t.texBase}-source-map.json`)))
  return targets.map((t, i) => ({ texBase: t.texBase, map: maps[i] }))
}

// ---- Internal ----

function getCached(projectName, filename) {
  const docCache = cache.get(projectName)
  if (!docCache) return undefined
  const entry = docCache.get(filename)
  if (!entry) return undefined
  const ttl = CACHE_TTL[filename] || DEFAULT_TTL
  if (Date.now() - entry.fetchedAt > ttl) {
    docCache.delete(filename)
    return undefined
  }
  return entry.data
}

function setCache(projectName, filename, data) {
  if (!cache.has(projectName)) cache.set(projectName, new Map())
  cache.get(projectName).set(filename, { data, fetchedAt: Date.now() })
}

function readJsonFromDisk(projectName, filename) {
  const filePath = localPath(projectName, filename)
  if (!filePath) return null
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    setCache(projectName, filename, data)
    return data
  } catch {
    return null
  }
}

async function fetchJson(projectName, filename) {
  try {
    const res = await fetch(`${serverUrl}/docs/${projectName}/${filename}`, { headers: authHeaders })
    if (!res.ok) return null
    const data = await res.json()
    setCache(projectName, filename, data)
    return data
  } catch {
    return null
  }
}

/**
 * Build a manifest-like object by scanning server/projects/ for project.json files.
 */
function buildManifestFromProjects() {
  if (!projectRoot) return null
  const projectsDir = path.join(projectRoot, 'server', 'projects')
  try {
    const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
    const documents = {}
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const projPath = path.join(projectsDir, entry.name, 'project.json')
      try {
        const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'))
        documents[entry.name] = {
          title: proj.title || entry.name,
          pages: proj.pages || 0,
          mainFile: proj.mainFile,
        }
      } catch { /* skip dirs without valid project.json */ }
    }
    if (Object.keys(documents).length === 0) return null
    const manifest = { documents }
    setCache('_root', 'manifest.json', manifest)
    return manifest
  } catch {
    return null
  }
}

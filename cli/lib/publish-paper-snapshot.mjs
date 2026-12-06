/**
 * Stage one built paper, at one accepted revision, as an immutable read-only
 * snapshot for the standalone Classroom reader.
 *
 * The bytes come from the addresses that already serve them, as in
 * publish-class-site.mjs: the server's project record, its document manifest,
 * its rendered pages and PDF, and the pinned history source for each Lean file
 * a page cites. Nothing else is fetched, so nothing else can be in the output:
 * no drafts, chat, annotations, source maps, word maps or other project files.
 * The staged tree is the explicit list below plus the reader application.
 *
 * Staging is not publication. This writes a fresh local directory and returns
 * it with a digest of every file; putting it anywhere a visitor can reach is a
 * separate operation that needs the owner's approval of that exact snapshot.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { renderPublishedShell } from '../../server/lib/publish-copy.mjs'
import { crefDisplay } from '../../shared/cref-display.mjs'
import { readOriginManifest } from '../../shared/origin-document.mjs'

const COMMIT = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const READING = /<metadata id="tlda-lean-reading">([^<]*)<\/metadata>/
// The published manifest is built field by field, nested records included, so
// nothing else the server says about the project can ride along.
function publishedRecord(record, revision, texBase) {
  const text = (value, name) => {
    if (typeof value !== 'string' || !value) throw new Error(`Paper snapshot: the project record has no ${name}; nothing staged`)
    return value
  }
  const count = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Paper snapshot: the project record's ${name} is ${JSON.stringify(value)}; nothing staged`)
    return value
  }
  const staged = record.targets.find(target => target.texBase === texBase)
  return {
    pages: count(staged?.pages, 'page count'),
    name: text(record.name, 'name'),
    title: text(record.title || record.name, 'title'),
    // A paper snapshot is one TeX target's pages, so these are what it is --
    // not the project's, which has no format of its own.
    format: 'svg',
    sourceFormat: 'tex',
    renderer: 'latex',
    documentFormat: 'paged',
    targets: record.targets.filter(target => target.texBase === texBase).map(target => ({ texBase: text(target.texBase, 'target name'), pages: count(target.pages, 'target page count') })),
    sourceRevision: revision,
  }
}
// The separate page list, likewise built field by field: pages and the view
// kind the reader needs. Source mapping, renderer details and anything else
// the build records stay out.
function publishedDocumentManifest(manifest, project, target) {
  if (manifest?.view?.kind !== 'svg-pages' || !Array.isArray(manifest.pages) || !manifest.pages.length) {
    throw new Error(`Paper snapshot: ${project}'s document manifest describes ${manifest?.view?.kind || 'no'} view with ${manifest?.pages?.length ?? 0} pages, not SVG pages; nothing staged`)
  }
  const size = (value, name) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`Paper snapshot: ${project}'s document manifest gives ${name} as ${JSON.stringify(value)}; nothing staged`)
    return value
  }
  return {
    version: 1,
    kind: 'tlda-document',
    pages: manifest.pages.filter(page => page?.file?.startsWith?.(`${target.texBase}-page-`)).map((page, index) => {
      if (!safePath(page?.file) || !/\.svg$/.test(page.file) || page.file.includes('/')) throw new Error(`Paper snapshot: ${project}'s document manifest names page ${index + 1} as ${JSON.stringify(page?.file)}; nothing staged`)
      return { file: page.file, width: size(page.width, `page ${index + 1} width`), height: size(page.height, `page ${index + 1} height`) }
    }),
    view: { kind: 'svg-pages' },
  }
}
export const REFERENCES_FILE = 'references.json'
// A TeX reference written in a Lean file, as the reading headers write them.
export const LEAN_REFERENCE = /\\(?:[cC]ref|ref|eqref|autoref)\{([^{}]+)\}/g
export const PAPER_SNAPSHOT_FILE = 'paper-snapshot.json'
export const UPSTREAM_FILE = 'upstream.json'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const safePath = path => typeof path === 'string' && !!path && !/[\\\0]/.test(path) && !path.startsWith('/')
  && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.'))

function unescapeXml(text) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
}

/** The Lean reading record a rendered page carries, or null. */
export function pageReading(svg) {
  const match = READING.exec(svg)
  if (!match) return null
  return JSON.parse(unescapeXml(match[1]))
}

export async function stagePaperSnapshot({ serverUrl, project, revision, basePath, distDir, headers = {}, fetchImpl = fetch, into = null, includeUpstream = [], target: texBase = null }) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project || '')) throw new Error(`Paper snapshot: invalid project name ${JSON.stringify(project)}; nothing staged`)
  if (!COMMIT.test(revision || '')) throw new Error(`Paper snapshot: the revision must be a full 40-character commit, got ${JSON.stringify(revision)}; nothing staged`)
  if (typeof basePath !== 'string' || !basePath.startsWith('/') || !basePath.endsWith('/')) throw new Error(`Paper snapshot: basePath must be an absolute path ending in /, got ${JSON.stringify(basePath)}; nothing staged`)
  const server = serverUrl.replace(/\/$/, '')
  const at = path => `${server}${path}`
  const get = async (path, what) => {
    const url = at(path)
    const response = await fetchImpl(url, { headers, redirect: 'error', cache: 'no-store' })
    if (!response.ok) throw new Error(`Paper snapshot: ${what} returned HTTP ${response.status} at ${url}; nothing staged`)
    return Buffer.from(await response.arrayBuffer())
  }
  const docs = path => `/docs/${encodeURIComponent(project)}/${path.split('/').map(encodeURIComponent).join('/')}`
  const record = async () => JSON.parse((await get(`/api/projects/${encodeURIComponent(project)}`, 'the project record')).toString('utf8'))

  const before = await record()
  if (before.sourceRevision !== revision) {
    throw new Error(`Paper snapshot: ${project} serves revision ${before.sourceRevision || '(none)'} (build ${before.buildStatus || 'unknown'}), not the requested ${revision}; nothing staged`)
  }
  // Recorded targets are a LaTeX build's; the manifest check below refuses
  // anything but SVG pages.
  if (before.buildStatus !== 'success' || !Array.isArray(before.targets) || !before.targets.length) {
    throw new Error(`Paper snapshot: ${project} is not a successfully built TeX paper (buildStatus ${before.buildStatus}, ${before.targets?.length ?? 0} targets); nothing staged`)
  }
  // One snapshot is one document. A project that builds several stages one
  // of them, named by its target; with one target, that is the one.
  const names = before.targets.map(candidate => candidate.texBase)
  if (texBase === null && names.length !== 1) {
    throw new Error(`Paper snapshot: ${project} builds ${names.length} documents (${names.join(', ')}); name one with --target; nothing staged`)
  }
  const chosen = before.targets.find(candidate => candidate.texBase === (texBase ?? names[0]))
  if (!chosen) throw new Error(`Paper snapshot: ${project} builds no target ${JSON.stringify(texBase)}; its targets are ${names.join(', ')}; nothing staged`)
  const target = chosen.texBase
  const files = new Map()
  const put = (path, bytes) => {
    if (!safePath(path)) throw new Error(`Paper snapshot: refusing unsafe published path ${JSON.stringify(path)}; nothing staged`)
    if (files.has(path) && !files.get(path).equals(bytes)) throw new Error(`Paper snapshot: two different files claim ${path}; nothing staged`)
    files.set(path, bytes)
  }

  // The paper is the document at the origin of the project's build output,
  // composed from its per-root manifests (shared/origin-document.mjs).
  const origin = await readOriginManifest(async path => {
    const url = at(docs(path))
    const response = await fetchImpl(url, { headers, redirect: 'error', cache: 'no-store' })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Paper snapshot: ${path} returned HTTP ${response.status} at ${url}; nothing staged`)
    return response.json()
  })
  if (!origin) throw new Error(`Paper snapshot: ${project} serves no built document (no document index or manifest under ${at(docs(''))}); nothing staged`)
  const documentManifest = publishedDocumentManifest(origin, project, chosen)
  if (documentManifest.pages.length !== chosen.pages) {
    throw new Error(`Paper snapshot: ${project}'s document manifest lists ${documentManifest.pages.length} pages named ${target}-page-N.svg, but target ${target} has ${chosen.pages}; nothing staged`)
  }
  put('document-manifest.json', Buffer.from(`${JSON.stringify(documentManifest, null, 2)}\n`))

  // Every citation, with the producing input and digest its page records.
  const citations = []
  for (const [index, page] of documentManifest.pages.entries()) {
    const svg = await get(docs(page.file), `page ${index + 1} (${page.file})`)
    const reading = pageReading(svg.toString('utf8'))
    if (reading) {
      if (reading.project !== project || reading.revision !== revision || reading.sourceRevision !== revision) {
        throw new Error(`Paper snapshot: page ${page.file} records reading for ${reading.project}@${reading.revision}, not ${project}@${revision}; nothing staged`)
      }
      for (const entry of reading.entries || []) {
        if (!safePath(entry.path) || !/^checks\/.+\.lean$/.test(entry.path) || !DIGEST.test(entry.sha256 || '')) {
          throw new Error(`Paper snapshot: page ${page.file} cites an invalid Lean file record ${JSON.stringify(entry.path)}; nothing staged`)
        }
        if (!COMMIT.test(reading.input || '')) throw new Error(`Paper snapshot: page ${page.file} records no producing input for ${entry.path}; nothing staged`)
        citations.push({ page: page.file, label: entry.label, path: entry.path, sha256: entry.sha256, input: reading.input, startLine: entry.startLine, endLine: entry.endLine,
          mappings: Array.isArray(entry.check?.mappings) ? entry.check.mappings : [] })
      }
    }
    put(page.file, svg)
  }

  // The source a citation opens is the file at that same revision. Every
  // citation is checked against what produced it: one published file per
  // path, so citations of one path must agree on input and digest, and a
  // disagreement refuses rather than keeping whichever came last.
  const cited = new Map()
  for (const citation of citations) {
    const seen = cited.get(citation.path)
    if (seen && (seen.input !== citation.input || seen.sha256 !== citation.sha256)) {
      throw new Error(`Paper snapshot: ${citation.path} is cited as input ${seen.input} SHA-256 ${seen.sha256} (${seen.page} ${seen.label}) and as input ${citation.input} SHA-256 ${citation.sha256} (${citation.page} ${citation.label}); nothing staged`)
    }
    if (!seen) cited.set(citation.path, citation)
  }
  for (const [path, { sha256: expected, input }] of cited) {
    const query = new URLSearchParams({ version: revision, file: path })
    const pinned = JSON.parse((await get(`/api/projects/${encodeURIComponent(project)}/history/shadow/source?${query}`, `the Lean source ${path}`)).toString('utf8'))
    if (pinned.project !== project || pinned.version !== revision || pinned.sourceRevision !== revision || pinned.file !== path || pinned.input !== input) {
      throw new Error(`Paper snapshot: the history source for ${path} answered ${pinned.project}@${pinned.version} input ${pinned.input}, not ${project}@${revision} input ${input}; nothing staged`)
    }
    const bytes = Buffer.from(String(pinned.content), 'utf8')
    if (sha256(bytes) !== expected) throw new Error(`Paper snapshot: ${path} at ${revision} has SHA-256 ${sha256(bytes)}, but the paper cites ${expected}; nothing staged`)
    // A cited range must lie in the file it cites; a range past its end is a
    // fault in the project's build, and the paper is not published with it.
    const text = bytes.toString('utf8')
    const lastLine = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
    for (const citation of citations.filter(candidate => candidate.path === path)) {
      if (!Number.isSafeInteger(citation.startLine) || !Number.isSafeInteger(citation.endLine) || citation.startLine < 1 || citation.startLine > citation.endLine || citation.endLine > lastLine) {
        throw new Error(`Paper snapshot: ${citation.page} ${citation.label} cites lines ${citation.startLine}–${citation.endLine} of ${path}, which has ${lastLine} lines; nothing staged`)
      }
    }
    put(`source/${path}`, bytes)
  }

  const upstream = await stageUpstreamPages({ citations, includeUpstream, project, at, headers, fetchImpl, put })

  const pdf = `${target}.pdf`
  put(pdf, await get(docs(pdf), 'the PDF'))

  // Every label a cited passage or a published Lean file refers to: the page
  // it is on, and what \Cref prints for it where the paper's cleveref names
  // it, from the build's theorem map. Nothing else the map holds.
  const theoremMap = JSON.parse((await get(docs(`${target}-theorem-map.json`), 'the theorem map')).toString('utf8'))

  // Last, after every read from the project: the same successful build of the
  // same revision is still the one served. Anything read above could
  // otherwise belong to a later build.
  const after = await record()
  if (after.sourceRevision !== revision) throw new Error(`Paper snapshot: ${project} moved from ${revision} to ${after.sourceRevision} while staging; nothing staged`)
  if (after.buildStatus !== 'success' || after.lastBuild !== before.lastBuild) {
    throw new Error(`Paper snapshot: ${project} was rebuilt while staging (build ${before.lastBuild} → ${after.lastBuild}, status ${after.buildStatus}); nothing staged`)
  }

  put('manifest.json', Buffer.from(`${JSON.stringify({ documents: { [project]: publishedRecord(before, revision, target) } }, null, 2)}\n`))
  const referred = new Set(citations.map(citation => citation.label))
  for (const [path, bytes] of files) {
    if (!path.startsWith('source/')) continue
    for (const match of bytes.toString('utf8').matchAll(LEAN_REFERENCE)) referred.add(match[1])
  }
  const references = {}
  for (const label of [...referred].sort()) {
    const record = theoremMap?.[label]
    if (!record || !Number.isSafeInteger(record.page)) continue
    // What \Cref prints where the paper loads cleveref; otherwise the
    // paper's own name for the claim's environment and its number.
    const name = crefDisplay({ type: record.cref, name: record.crefName, number: record.number })
      || (record.envName && record.number ? `${record.envName} ${record.number}` : null)
    references[label] = { page: record.page, ...(name ? { name } : {}) }
  }
  put(REFERENCES_FILE, Buffer.from(`${JSON.stringify(references, null, 2)}\n`))
  put(UPSTREAM_FILE, Buffer.from(`${JSON.stringify(upstream.rows, null, 2)}\n`))
  put('page-info.json', Buffer.from(`${JSON.stringify(documentManifest.pages.map(({ file, width, height }) => ({ file, width, height })), null, 2)}\n`))

  // Everything is written to a fresh directory and moved to --into only once
  // the snapshot is complete, so a failure leaves --into as it was: absent or
  // empty, never holding part of a snapshot.
  if (into) {
    const existing = await readdir(into).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    if (existing.length) throw new Error(`Paper snapshot: ${into} is not empty; staging needs a clean directory`)
    await mkdir(dirname(into), { recursive: true })
  }
  const staging = await mkdtemp(into ? join(dirname(into), `.${basename(into)}.staging-`) : join(tmpdir(), `tlda-paper-${project}-`))
  try {
    for (const [path, bytes] of files) {
      const destination = join(staging, ...path.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, bytes)
    }
    await stageReaderShell({ staging, distDir, basePath, project, revision })
    const inventory = await snapshotInventory(staging)
    const snapshot = { version: 1, kind: 'tlda-paper-snapshot', project, revision, target, files: inventory,
      rootSha256: sha256(JSON.stringify(inventory)) }
    await writeFile(join(staging, PAPER_SNAPSHOT_FILE), `${JSON.stringify(snapshot, null, 2)}\n`)
    const cited = citations.map(({ mappings, ...citation }) => citation)
    if (!into) return { staging, snapshot, cited, upstream: upstream.rows, upstreamSkipped: upstream.skipped }
    await rmdir(into).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rename(staging, into)
    return { staging: into, snapshot, cited, upstream: upstream.rows, upstreamSkipped: upstream.skipped }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

// The other projects' passages a cited claim's author mappings name, for
// read-in-place. Only projects the stager names in includeUpstream, and of
// those only the one page holding each mapped label, at the upstream's head
// when staged: the one revision a mapping can name, pinned by its history
// path so a later head cannot change it. Read with the stager's own
// credential through the existing source-head and history routes. A mapping that is not
// included, refused, or not found at exactly one place stages nothing at all
// (no row, no file, no revision) and is reported only to the stager.
async function stageUpstreamPages({ citations, includeUpstream, project, at, headers, fetchImpl, put }) {
  const included = new Set(includeUpstream)
  for (const name of included) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === project) throw new Error(`Paper snapshot: --include-upstream ${JSON.stringify(name)} is not another project's name; nothing staged`)
  }
  const mapped = new Map()
  for (const citation of citations) {
    for (const mapping of citation.mappings) {
      if (typeof mapping?.project !== 'string' || typeof mapping?.label !== 'string' || !mapping.label) continue
      mapped.set(`${mapping.project}:${mapping.label}`, { project: mapping.project, label: mapping.label })
    }
  }
  const rows = [], skipped = []
  const read = async path => {
    const response = await fetchImpl(at(path), { headers, redirect: 'error', cache: 'no-store' })
    return { status: response.status, ok: response.ok, bytes: response.ok ? Buffer.from(await response.arrayBuffer()) : null }
  }
  for (const { project: up, label } of [...mapped.values()].sort((a, b) => `${a.project}:${a.label}`.localeCompare(`${b.project}:${b.label}`))) {
    const skip = reason => { skipped.push({ project: up, label, reason }) }
    if (!included.has(up)) { skip('not included (--include-upstream)'); continue }
    const base = `/api/projects/${encodeURIComponent(up)}`
    const head = await read(`${base}/source-head`)
    if (!head.ok) { skip(`source-head answered HTTP ${head.status}`); continue }
    const revision = JSON.parse(head.bytes.toString('utf8'))?.revision
    if (!COMMIT.test(revision || '')) { skip('no accepted source'); continue }
    const rev7 = revision.slice(0, 7)
    const meta = await read(`${base}/history/shadow/${rev7}/meta`)
    if (!meta.ok) { skip(`the head's labels answered HTTP ${meta.status}`); continue }
    const targets = JSON.parse(meta.bytes.toString('utf8'))?.targets || []
    const hits = targets.flatMap(target => (Array.isArray(target.labels) ? target.labels : []).filter(entry => entry.label === label).map(entry => ({ texBase: target.texBase, ...entry })))
    if (hits.length !== 1) { skip(hits.length ? `the label is defined ${hits.length} times at the head` : 'the label is not at the head'); continue }
    const [hit] = hits
    const name = `${hit.texBase}-page-${hit.page}.svg`
    if (!safePath(name) || name.includes('/') || !Number.isSafeInteger(hit.page) || hit.page < 1) { skip('the head names an unusable page'); continue }
    const page = await read(`/docs/${encodeURIComponent(up)}/history/shadow-${rev7}/${encodeURIComponent(name)}`)
    if (!page.ok) { skip(`the page answered HTTP ${page.status}`); continue }
    // The page as drawn, without the build's metadata about its sources.
    const svg = Buffer.from(page.bytes.toString('utf8').replace(/<metadata\b[^>]*>[\s\S]*?<\/metadata>/g, ''))
    const file = `upstream/${up}@${rev7}/${name}`
    put(file, svg)
    const number = typeof hit.number === 'string' ? hit.number : null
    const y = value => Number.isFinite(value) ? value : null
    rows.push({ project: up, label, revision, number, page: hit.page, file, sha256: sha256(svg), yTop: y(hit.yTop), yBottom: y(hit.yBottom) })
  }
  return { rows, skipped }
}

// The standalone Classroom reader, as the existing course copy carries it:
// the built application and one shell holding this destination's config.
async function stageReaderShell({ staging, distDir, basePath, project, revision }) {
  const shellSource = join(distDir, 'classroom.html')
  if (!existsSync(shellSource)) throw new Error(`Paper snapshot: ${distDir} holds no classroom.html; run the client build first`)
  // Only the files the reader shell reaches: its own tags, then every built
  // file a reached file names by path. The writing app's bundle and anything
  // else in the build stay out. Classroom's in-page PDF renderer (pdf.js, its
  // worker, fonts and wasm) is reachable from the shared bundle but a paper
  // never runs it: the paper's PDF is a download link. It is not followed.
  const pdfRenderer = path => path.startsWith('assets/pdfjs/') || /^assets\/(?:pdfPages|pdf\.worker\.min)-[^/]+$/.test(path)
  for (const path of await readerClosure(distDir, shellSource, pdfRenderer)) {
    await mkdir(dirname(join(staging, path)), { recursive: true })
    await cp(join(distDir, path), join(staging, path))
  }
  const config = {
    name: `paper:${project}@${revision.slice(0, 12)}`,
    database: { http: '', ws: '' },
    store: { http: '', ws: '' },
    licenseKey: '',
    pages: 'files',
    frontend: 'classroom',
    publication: 'paper',
    basePath,
  }
  await writeFile(join(staging, 'app.html'), renderPublishedShell(await readFile(shellSource, 'utf8'), config))
}

const REFERENCE = /(?:["'`(]|\bsrc=|\bhref=)\s*["']?((?:\.{1,2}\/|\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|mjs|css|woff2?|ttf|otf|wasm|png|svg|json))(?=["'`)?#])/g

// A reference resolved to the one exact path in the build it means:
// root-relative ("/x", or "assets/x" as Vite's preload list writes it,
// relative to the build root) or relative to the file that names it ("./x",
// "../x", or a bare name, as new URL(name, import.meta.url) writes it).
// Never a match on a file name alone, and never a second guess: an
// "assets/" reference the build root does not hold refuses the snapshot.
function resolveReference(reference, from, built) {
  const fromDir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : ''
  const rootRelative = reference.startsWith('/') || reference.startsWith('assets/')
  const parts = []
  for (const part of (rootRelative ? reference.replace(/^\//, '') : fromDir + reference).split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop() } else if (part && part !== '.') parts.push(part)
  }
  const path = parts.join('/')
  if (built.has(path)) return path
  if (reference.startsWith('assets/')) throw new Error(`Paper snapshot: ${from} preloads ${reference}, which the build root does not hold; nothing staged`)
  return null
}

async function readerClosure(distDir, shellSource, excluded) {
  const built = new Set()
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && !/\.(?:map|gz|br|html)$/.test(entry.name) && entry.name !== '.DS_Store') built.add(relative(distDir, path).split(sep).join('/'))
    }
  }
  await walk(distDir)
  const reached = new Set()
  const pending = [{ from: relative(distDir, shellSource).split(sep).join('/'), text: await readFile(shellSource, 'utf8') }]
  while (pending.length) {
    const { from, text } = pending.pop()
    for (const match of text.matchAll(REFERENCE)) {
      const path = resolveReference(match[1], from, built)
      if (!path || reached.has(path) || excluded(path)) continue
      reached.add(path)
      if (/\.(?:js|mjs|css)$/.test(path)) pending.push({ from: path, text: await readFile(join(distDir, path), 'utf8') })
    }
  }
  return [...reached].sort()
}

async function snapshotInventory(root) {
  const out = []
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) {
        const bytes = await readFile(path)
        out.push({ path: relative(root, path).split(sep).join('/'), size: (await stat(path)).size, sha256: sha256(bytes) })
      }
    }
  }
  await walk(root)
  return out.filter(file => file.path !== PAPER_SNAPSHOT_FILE)
}

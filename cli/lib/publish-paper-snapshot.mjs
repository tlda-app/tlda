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
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { renderPublishedShell } from '../../server/lib/publish-copy.mjs'

const COMMIT = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const READING = /<metadata id="tlda-lean-reading">([^<]*)<\/metadata>/
// The published manifest is built field by field, nested records included, so
// nothing else the server says about the project can ride along.
function publishedRecord(record, revision) {
  const text = (value, name) => {
    if (typeof value !== 'string' || !value) throw new Error(`Paper snapshot: the project record has no ${name}; nothing staged`)
    return value
  }
  const count = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Paper snapshot: the project record's ${name} is ${JSON.stringify(value)}; nothing staged`)
    return value
  }
  return {
    name: text(record.name, 'name'),
    title: text(record.title || record.name, 'title'),
    format: text(record.format, 'format'),
    sourceFormat: text(record.sourceFormat, 'source format'),
    renderer: text(record.renderer, 'renderer'),
    documentFormat: text(record.documentFormat, 'document format'),
    pages: count(record.pages, 'page count'),
    targets: record.targets.map(target => ({ texBase: text(target.texBase, 'target name'), pages: count(target.pages, 'target page count') })),
    sourceRevision: revision,
  }
}
export const PAPER_SNAPSHOT_FILE = 'paper-snapshot.json'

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

export async function stagePaperSnapshot({ serverUrl, project, revision, basePath, distDir, headers = {}, fetchImpl = fetch, into = null }) {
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
  if (before.buildStatus !== 'success' || before.documentFormat !== 'paged' || !Array.isArray(before.targets) || before.targets.length !== 1) {
    throw new Error(`Paper snapshot: ${project} is not one successfully built paged document (buildStatus ${before.buildStatus}, documentFormat ${before.documentFormat}, ${before.targets?.length ?? 0} targets); nothing staged`)
  }
  const target = before.targets[0].texBase
  const files = new Map()
  const put = (path, bytes) => {
    if (!safePath(path)) throw new Error(`Paper snapshot: refusing unsafe published path ${JSON.stringify(path)}; nothing staged`)
    if (files.has(path) && !files.get(path).equals(bytes)) throw new Error(`Paper snapshot: two different files claim ${path}; nothing staged`)
    files.set(path, bytes)
  }

  const documentManifestBytes = await get(docs('document-manifest.json'), 'the document manifest')
  const documentManifest = JSON.parse(documentManifestBytes.toString('utf8'))
  if (documentManifest?.view?.kind !== 'svg-pages' || !Array.isArray(documentManifest.pages) || !documentManifest.pages.length) {
    throw new Error(`Paper snapshot: ${project}'s document manifest describes ${documentManifest?.view?.kind || 'no'} view with ${documentManifest?.pages?.length ?? 0} pages, not SVG pages; nothing staged`)
  }
  put('document-manifest.json', documentManifestBytes)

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
        citations.push({ page: page.file, label: entry.label, path: entry.path, sha256: entry.sha256, input: reading.input })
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
    put(`source/${path}`, bytes)
  }

  const pdf = `${target}.pdf`
  put(pdf, await get(docs(pdf), 'the PDF'))

  const after = await record()
  if (after.sourceRevision !== revision) throw new Error(`Paper snapshot: ${project} moved from ${revision} to ${after.sourceRevision} while staging; nothing staged`)

  put('manifest.json', Buffer.from(`${JSON.stringify({ documents: { [project]: publishedRecord(before, revision) } }, null, 2)}\n`))
  put('page-info.json', Buffer.from(`${JSON.stringify(documentManifest.pages.map(({ file, width, height }) => ({ file, width, height })), null, 2)}\n`))

  const staging = into || await mkdtemp(join(tmpdir(), `tlda-paper-${project}-`))
  try {
    await mkdir(staging, { recursive: true })
    if ((await readdir(staging)).length) throw new Error(`Paper snapshot: ${staging} is not empty; staging needs a clean directory`)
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
    return { staging, snapshot, cited: citations }
  } catch (error) {
    if (!into) await rm(staging, { recursive: true, force: true })
    throw error
  }
}

// The standalone Classroom reader, as the existing course copy carries it:
// the built application and one shell holding this destination's config.
async function stageReaderShell({ staging, distDir, basePath, project, revision }) {
  const shellSource = join(distDir, 'classroom.html')
  if (!existsSync(shellSource)) throw new Error(`Paper snapshot: ${distDir} holds no classroom.html; run the client build first`)
  // Only the files the reader shell reaches: its own tags, then every built
  // file named inside a file already reached. The writing app's bundle and
  // anything else in the build stay out. Classroom's in-page PDF renderer
  // (pdf.js, its worker, fonts and wasm) is reachable from the shared bundle
  // but a paper never runs it: the paper's PDF is a download link.
  const pdfRenderer = path => path.startsWith('assets/pdfjs/') || /^assets\/(?:pdfPages|pdf\.worker\.min)-[^/]+$/.test(path)
  for (const path of (await readerClosure(distDir, shellSource)).filter(path => !pdfRenderer(path))) {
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

async function readerClosure(distDir, shellSource) {
  const built = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && !/\.(?:map|gz|br|html)$/.test(entry.name) && entry.name !== '.DS_Store') built.push(relative(distDir, path).split(sep).join('/'))
    }
  }
  await walk(distDir)
  const reached = new Set()
  const pending = [await readFile(shellSource, 'utf8')]
  while (pending.length) {
    const text = pending.pop()
    for (const path of built) {
      if (reached.has(path) || !text.includes(basename(path))) continue
      reached.add(path)
      if (/\.(?:js|mjs|css)$/.test(path)) pending.push(await readFile(join(distDir, path), 'utf8'))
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

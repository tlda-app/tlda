import { parentPort, workerData } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import winkNLP from 'wink-nlp'
import model from 'wink-eng-lite-web-model'
import BM25Vectorizer from 'wink-nlp/utilities/bm25-vectorizer.js'
import winkIts from 'wink-nlp/src/its.js'
import { resolveFromProjects } from './project-former-names.mjs'
import { renameProjectFilesRows } from './project-rename-references.mjs'

import { normalizeSourceManifest, sourceManifestContext } from '../../shared/source-manifest.mjs'
import { normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { resolveContainedPath } from './path-containment.mjs'
import { PASSAGE_SCORE_MAX, documentBlocks, documentPassages, documentSearchExcerpt } from '../../shared/document-passages.mjs'
import { documentProjectMatch } from '../../shared/fleet-search-query.mjs'
import { DOCUMENT_SEARCH_EXTENSIONS, DOCUMENT_SEARCH_SKIP_DIR, MAX_DOCUMENT_SEARCH_FILE_BYTES, documentSearchExt } from '../../shared/document-search-files.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { checkpointProjectPartWriteback } from './project-part-writeback.mjs'
import { DocHistoryStore } from './doc-history-store.mjs'
import { appendSlowQueryLine } from './slowquery-log.mjs'

const projectsDir = workerData.projectsDir
const searchOnly = Boolean(workerData.searchOnly)
const dataDir = join(projectsDir, '..', 'data')
let db = null
let count = null
let read = null
let remove = null
let insert = null
let seedInsert = null
let replace = null
let seed = null
if (!searchOnly) {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
  db = new Database(join(dataDir, 'project-files.sqlite'))
  db.pragma('auto_vacuum = INCREMENTAL')
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  db.pragma('wal_autocheckpoint = 1000')
  db.pragma('journal_size_limit = 67108864')
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_files (
      project TEXT NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (project, path)
    );
    CREATE INDEX IF NOT EXISTS project_files_path_project
      ON project_files(path, project);
  `)

  count = db.prepare('SELECT COUNT(*) AS count FROM project_files WHERE project = ?')
  read = db.prepare('SELECT path FROM project_files WHERE project = ? ORDER BY path')
  remove = db.prepare('DELETE FROM project_files WHERE project = ?')
  insert = db.prepare('INSERT INTO project_files (project, path) VALUES (?, ?)')
  seedInsert = db.prepare('INSERT OR IGNORE INTO project_files (project, path) VALUES (?, ?)')
  replace = db.transaction((project, paths) => {
    remove.run(project)
    for (const filePath of paths) insert.run(project, filePath)
  })
  seed = db.transaction((project, paths) => {
    for (const filePath of paths) seedInsert.run(project, filePath)
  })
}
const nlp = searchOnly ? winkNLP(model) : null

const normalizeSearchText = (value) => String(value || '').replace(/\s+/g, ' ').trim()

const sourceSearchFiles = DOCUMENT_SEARCH_EXTENSIONS
const sourceSearchExt = documentSearchExt

const documentSearchScore = ({ project, title, label, text }, query, terms, currentProject) => {
  const hay = `${title || ''} ${label || ''} ${text || ''}`.toLowerCase()
  const q = query.toLowerCase()
  let score = 0
  if (q && hay.includes(q)) score += 80
  for (const term of terms) if (term && hay.includes(term)) score += 12
  if (title?.toLowerCase?.().includes(q)) score += 30
  if (label?.toLowerCase?.().includes(q)) score += 12
  if (project && currentProject && project === currentProject) score += 35
  return score
}

/**
 * The rendered page a card should show for a hit in `file`: the page built from
 * it; for a markdown part, the page it is served as; for a Quarto file that is
 * no page of its own (an include), the project's page, which marks the
 * included lines with their own file. Null when nothing renders it as HTML
 * (LaTeX, PDF), so the result opens the project instead.
 */
function cardPageFor(name, file, pages) {
  const html = pages.filter(page => /\.html$/i.test(String(page?.file || '')))
  const own = html.find(page => page?.source?.file === file)
  if (own) return own.file
  if (/\.(md|markdown)$/i.test(file)) return file.replace(/\.(md|markdown)$/i, '.html')
  // An include: the page whose source closure has it. A file no page reads
  // has no card -- the project's first page would be a different document.
  const sourceRoot = resolve(projectsDir, name, 'source')
  for (const page of html) {
    const root = page?.source?.file
    if (!root) continue
    const key = `${name}\u0000${root}`
    let closure = _closureCache.get(key)
    if (!closure) {
      try { closure = new Set(scanMarkdownDependencyClosure(root, sourceRoot, { includeNavigationLinks: false }).files) } catch { closure = new Set() }
      _closureCache.set(key, closure)
    }
    if (closure.has(file)) return page.file
  }
  return null
}
// Per search: a page's closure is read once for all the hits in its project.
let _closureCache = new Map()

// Linked projects -- those with a revision store and published source -- listed
// once a minute: the projects volume also holds directories by the thousand
// that are not projects, and checking each on every search is what the
// manifest loop avoided. A directory with a project.json and a source folder
// but no revision store is not a linked project and is not searched.
let _sourceProjects = { at: 0, names: [] }
function projectsWithSource() {
  if (Date.now() - _sourceProjects.at < 60_000) return _sourceProjects.names
  let names = []
  try {
    names = readdirSync(projectsDir).filter(name => !name.startsWith('.')
      && existsSync(join(projectsDir, name, '.source-lifecycle'))
      && existsSync(join(projectsDir, name, 'source')))
  } catch {
    names = []
  }
  _sourceProjects = { at: Date.now(), names }
  return names
}

// A project's notes anchored to a source line, from its room snapshot: the
// tags on a passage. Parsed again only when the snapshot changes.
const _notesCache = new Map()
function readProjectNotes(name) {
  const path = join(projectsDir, name, 'sync-snapshot.json')
  let stat
  try { stat = statSync(path) } catch { return [] }
  const cached = _notesCache.get(name)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.notes
  let notes = []
  try {
    const snapshot = JSON.parse(readFileSync(path, 'utf8'))
    for (const record of snapshot?.documents || []) {
      const shape = record?.state
      if (shape?.typeName !== 'shape' || shape.type !== 'math-note') continue
      const anchor = shape.meta?.sourceAnchor
      const text = String(shape.props?.text || '').trim()
      if (!text || !anchor || anchor.anchored === false || !Number.isFinite(Number(anchor.line)) || !anchor.file) continue
      notes.push({ id: shape.id, text, file: String(anchor.file).replace(/^\.\//, ''), line: Number(anchor.line) })
    }
  } catch {
    notes = []
  }
  _notesCache.set(name, { mtimeMs: stat.mtimeMs, notes })
  return notes
}

function readProjectPages(name) {
  try {
    const pages = JSON.parse(readFileSync(join(projectsDir, name, 'output', 'page-info.json'), 'utf8'))
    return Array.isArray(pages) ? pages : []
  } catch {
    return []
  }
}

// What a project's documents are: its published source, the tree of its head
// revision. The client-sent manifest this used to read (`project_files`) has no
// writer in the tree, so every project linked since searched as empty.
// Build output and caches beside the documents are not documents.
const SOURCE_SKIP_DIR = DOCUMENT_SEARCH_SKIP_DIR
const MAX_SEARCH_FILE_BYTES = MAX_DOCUMENT_SEARCH_FILE_BYTES
function sourceSearchFilesOf(sourceRoot) {
  const out = []
  const walk = (dir, rel) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!SOURCE_SKIP_DIR.test(entry.name)) walk(join(dir, entry.name), path)
      } else if (entry.isFile() && sourceSearchFiles.has(sourceSearchExt(entry.name))) {
        out.push(path)
      }
    }
  }
  walk(sourceRoot, '')
  return out.sort()
}

// File text by path, kept while the file is unchanged: with no cap on files a
// search reads every document, and most of them are the same as last time.
const _sourceTextCache = new Map()
function readSourceText(path) {
  let stat
  try { stat = statSync(path) } catch { return '' }
  if (stat.size > MAX_SEARCH_FILE_BYTES) return ''
  const cached = _sourceTextCache.get(path)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text
  let text = ''
  try { text = readFileSync(path, 'utf8') } catch { text = '' }
  _sourceTextCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, text })
  return text
}

function readProjectSourceSearchEntries(project) {
  const name = project?.name
  if (!name) return []
  const sourceRoot = resolve(projectsDir, name, 'source')
  const files = sourceSearchFilesOf(sourceRoot)
  return files.map((file, index) => {
    let text = ''
    try {
      text = readSourceText(resolveContainedPath(sourceRoot, file))
    } catch {
      text = ''
    }
    return {
      sourceKind: 'source',
      index,
      project: name,
      title: project.title || name,
      page: null,
      file,
      label: file,
      anchor: null,
      text,
    }
  })
}

// The search reads a project's documents from the historical document index
// (doc-history.db, beside fleet.db): the files of its newest indexed version
// that hold the query's terms. Walking and reading every project's source
// tree on each query cost ~35 ms a project, ~3 s a search on testing
// (2026-11-29), and the one search worker queued every search behind it.
let _docHistory = null
function docHistoryAt(path) {
  if (_docHistory?.dbPath !== path) {
    _docHistory?.close()
    _docHistory = new DocHistoryStore(path)
  }
  return _docHistory
}

function indexedSourceSearchEntries(projects, terms, docHistoryPath, phases) {
  const at = performance.now()
  const current = docHistoryAt(docHistoryPath).currentDocumentFiles({ projects: projects.map(project => project.name), terms })
  const byProject = new Map()
  phases.index = current ? 'present' : 'missing'
  if (!current) console.warn(`[document-search] ${docHistoryPath} does not exist, so every project's source was read from disk`)
  const projectByName = new Map(projects.map(project => [project.name, project]))
  // A project the index holds no version of (never built since the index
  // existed, or its backfill has not reached it) is read from its source tree
  // as before, so it is not left out of search. Only those projects.
  const indexedNames = new Set(current?.indexed || [])
  for (const project of projects) {
    if (indexedNames.has(project.name)) continue
    const entries = readProjectSourceSearchEntries(project)
    byProject.set(project.name, entries)
    phases.unindexedProjects += 1
    phases.files += entries.length
  }
  for (const { project: name, file, blob } of current?.files || []) {
    const project = projectByName.get(name)
    let entries = byProject.get(name)
    if (!entries) byProject.set(name, entries = [])
    entries.push({ sourceKind: 'source', index: entries.length, project: name, title: project.title || name, page: null, file, label: file, anchor: null, blob })
    phases.files += 1
  }
  phases.indexMs = performance.now() - at
  return { byProject, text: current?.text || null }
}

// Rows in the order the search returns them: score, then the project's time,
// then its name, then the order they were found in, which is the project's
// place in the list, its notes before its files, and file and passage order.
const comparePosition = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}
const compareFound = (a, b) => (b.row.score - a.row.score)
  || ((b.row.timestamp || '').localeCompare(a.row.timestamp || ''))
  || a.row.project.localeCompare(b.row.project)
  || comparePosition(a.position, b.position)

// Tokenizing is ~10s per MB and, measured with phase timers, 99% of the cost of
// documentAssociations — 134,118ms of a 135,610ms call, against 284ms for the
// pairwise loop that looks like the expensive part. The canvas re-posts the same
// documents every time it reconnects, so without this each reopen pays it again.
// Keyed on content, so a hit returns the identical token array rather than an
// approximation, and associations are unchanged.
const _tokenCache = new Map()
const TOKEN_CACHE_MAX = 300
function documentAssociationTokens(text) {
  const key = createHash('sha1').update(text).digest('base64')
  const cached = _tokenCache.get(key)
  if (cached) return cached
  const tokens = nlp.readDoc(text)
    .tokens()
    .filter(token => token.out(nlp.its.type) === 'word' && !token.out(nlp.its.stopWordFlag))
    .out(nlp.its.stem)
  // Bounded so a long-lived worker cannot grow without limit; oldest key first.
  if (_tokenCache.size >= TOKEN_CACHE_MAX) _tokenCache.delete(_tokenCache.keys().next().value)
  _tokenCache.set(key, tokens)
  return tokens
}

function materializedSourceFile(project, outputFile) {
  const manifestPath = join(projectsDir, project, 'source', '.tlda', 'parts.json')
  if (!existsSync(manifestPath)) return null
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const part = (manifest.parts || []).find(item => {
      const source = String(item.path || item.storage?.path || '').replace(/\\/g, '/')
      return source.replace(/\.(md|markdown)$/i, '.html') === outputFile
    })
    return part ? String(part.path || part.storage?.path || '') : null
  } catch {
    return null
  }
}

function documentText(project, document) {
  if (document.kind === 'shared') return String(document.text || '').slice(0, 240_000)
  if (document.kind === 'materialized') {
    const sourceFile = materializedSourceFile(project.name, String(document.path || ''))
    if (!sourceFile) return ''
    try {
      const sourcePath = resolveContainedPath(resolve(projectsDir, project.name, 'source'), sourceFile)
      return existsSync(sourcePath) ? readFileSync(sourcePath, 'utf8').slice(0, 240_000) : ''
    } catch {
      return ''
    }
  }
  // Capped like the two branches above. Without this it returned the WHOLE project
  // source — up to 80 files x 80 KB — and documentAssociations then tokenized that
  // per document, so N doc views cost N x 6.4 MB of wink-NLP work.
  return readProjectSourceSearchEntries(project).map(entry => entry.text).join('\n').slice(0, 240_000)
}

function documentAssociations(projectName, requestedDocuments) {
  const topK = 3
  const threshold = 0.15
  const project = readProject(projectName)
  if (!project) throw new Error(`Project "${projectName}" not found`)
  const candidates = (Array.isArray(requestedDocuments) ? requestedDocuments : [])
    .slice(0, 100)
    .map(document => {
      const id = String(document?.id || '')
      const kind = ['primary', 'materialized', 'shared'].includes(document?.kind) ? document.kind : null
      return id && kind ? { ...document, id, kind } : null
    })
    .filter(Boolean)
  if (candidates.length < 2) return []
  // Every `primary` document in a project resolves to the SAME text, and `materialized`
  // ones repeat whenever two views share a part — so tokenizing per document did the
  // identical wink-NLP pass up to 100 times. Key by what actually determines the text.
  const tokensBySource = new Map()
  const documents = candidates
    .map(document => {
      const { id, kind } = document
      // `shared` carries its text on the request, so it is per-document and not shared here.
      const key = kind === 'primary' ? 'primary'
        : kind === 'materialized' ? `materialized:${String(document.path || '')}`
        : null
      if (key === null) return { id, tokens: documentAssociationTokens(documentText(project, document)) }
      let tokens = tokensBySource.get(key)
      if (!tokens) {
        tokens = documentAssociationTokens(documentText(project, document))
        tokensBySource.set(key, tokens)
      }
      return { id, tokens }
    })
    .filter(document => document?.tokens.length > 0)
  if (documents.length < 2) return []

  const vectorizer = BM25Vectorizer({ norm: 'l2' })
  for (const document of documents) vectorizer.learn(document.tokens)
  const vectors = documents.map((_, index) => vectorizer.doc(index).out(winkIts.vector))
  const selected = new Map()
  for (let i = 0; i < documents.length; i++) {
    const neighbors = []
    for (let j = 0; j < documents.length; j++) {
      if (i === j) continue
      let weight = 0
      for (let term = 0; term < vectors[i].length; term++) {
        weight += vectors[i][term] * vectors[j][term]
      }
      if (weight >= threshold) neighbors.push({ index: j, weight })
    }
    neighbors
      .sort((a, b) => (b.weight - a.weight) || documents[a.index].id.localeCompare(documents[b.index].id))
      .slice(0, topK)
      .forEach(({ index, weight }) => {
        const source = documents[i].id
        const target = documents[index].id
        const [a, b] = source < target ? [source, target] : [target, source]
        const key = `${a}\0${b}`
        selected.set(key, Math.max(selected.get(key) || 0, weight))
      })
  }
  return [...selected.entries()]
    .map(([key, weight]) => {
      const [source, target] = key.split('\0')
      return { source, target, weight: Number(weight.toFixed(6)) }
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target))
}

// The timestamp a document row carries, and the only one it has: the project's,
// not the file's. Bounding uses the same field the row displays, so a returned
// row can never show a date outside the header's window.
const projectSearchTimestamp = (project) =>
  project.lastBuild || project.updatedAt || project.createdAt || null

// Same rule as the fleet path's SQL (`message-filter-sql.mjs` cases since/before):
// `>= since`, `< before`, and a row with no timestamp is not excluded by a bound.
const withinSearchBound = (timestamp, since, before) => {
  if (!timestamp) return true
  if (since && timestamp < since) return false
  if (before && timestamp >= before) return false
  return true
}

function searchContent(query, options = {}) {
  // Test seam: hold the worker inside a synchronous call, as a slow query
  // does, for the one query named.
  if (process.env.TLDA_DOCUMENT_SEARCH_TEST_BLOCK_QUERY && query === process.env.TLDA_DOCUMENT_SEARCH_TEST_BLOCK_QUERY) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.TLDA_DOCUMENT_SEARCH_TEST_BLOCK_MS || 60_000))
  }
  const q = normalizeSearchText(query)
  if (q.length < 2) return []
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 50
  const currentProject = String(options.currentProject || '').trim()
  const since = String(options.since || '').trim() || null
  const before = String(options.before || '').trim() || null
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
  if (!options.docHistoryPath) throw new Error('searchContent needs docHistoryPath, the doc-history.db its documents are read from')
  const phases = { startedAt: performance.now(), listMs: 0, indexMs: 0, notesMs: 0, matchMs: 0, passagesMs: 0,
    index: null, projects: 0, unindexedProjects: 0, notes: 0, files: 0, readFiles: 0, bytes: 0, matchedFiles: 0, rows: 0 }
  // The project loop runs off the projects that have published source
  // (`projectsWithSource`, listed once a minute): the volume holds tens of
  // thousands of dirs (30,862 on the serving box — 418ms of readdir +
  // project.json parses per search), and only these have documents.
  const projects = projectsWithSource()
    .filter(name => !options.project || name === String(options.project))
    .filter(name => documentProjectMatch(options.projectFilter, name) !== false)
    .map(name => readProject(name))
    .filter(p => p?.name && !p.archived)
    // The bound is project-granular, so it is applied before the file reads
    // rather than after: an out-of-window project costs no disk at all.
    .filter(p => withinSearchBound(projectSearchTimestamp(p), since, before))
    .slice(0, 200)
  phases.listMs = performance.now() - phases.startedAt
  phases.projects = projects.length
  const indexed = indexedSourceSearchEntries(projects, terms, options.docHistoryPath, phases)
  const found = []
  const candidates = []
  const phraseLower = q.toLowerCase()
  let pages = null
  let pagesFor = null
  _closureCache = new Map()
  for (const [projectIndex, project] of projects.entries()) {
    let at = performance.now()
    // Tags: a note anchored to a line finds that place by its own words, read
    // with the paragraph it is on, so "the mean and the prior guess" finds a
    // passage that is all mathematics.
    const sourceRoot = resolve(projectsDir, project.name, 'source')
    const notes = readProjectNotes(project.name)
    phases.notes += notes.length
    for (const [noteIndex, note] of notes.entries()) {
      let paragraph = ''
      try {
        const block = documentBlocks(readSourceText(resolveContainedPath(sourceRoot, note.file)))
          .find(b => b.start <= note.line && note.line <= b.end + 1)
        paragraph = block?.text || ''
      } catch { paragraph = '' }
      const hay = `${note.text}\n${paragraph}`.toLowerCase()
      if (!terms.every(term => hay.includes(term))) continue
      if (pages === null || pagesFor !== project.name) { pages = readProjectPages(project.name); pagesFor = project.name }
      const cardPage = cardPageFor(project.name, note.file, pages)
      const snippet = documentSearchExcerpt(note.text, q, terms)
      found.push({ position: [projectIndex, 0, noteIndex, 0], row: {
        source: 'project',
        type: 'document_content',
        id: `document:${project.name}:note:${note.id}`,
        timestamp: projectSearchTimestamp(project),
        project: project.name,
        doc: project.name,
        title: project.title || project.name,
        text: snippet,
        snippet,
        page: null,
        file: note.file,
        line: note.line,
        cardUrl: cardPage ? `/docs/${project.name}/${cardPage}` : null,
        label: `${note.file}:${note.line} · tag`,
        anchor: null,
        sourceKind: 'note',
        score: 150 + (note.text.toLowerCase().includes(q.toLowerCase()) ? 80 : 0),
      } })
    }
    phases.notesMs += performance.now() - at
    // The most any row of a file can score, from what is known without its
    // text: every term is in it, the phrase may be, and so may the best passage.
    for (const entry of indexed.byProject.get(project.name) || []) {
      const bound = 80 + 12 * terms.length
        + (entry.title?.toLowerCase?.().includes(phraseLower) ? 30 : 0)
        + (entry.label?.toLowerCase?.().includes(phraseLower) ? 12 : 0)
        + (project.name && currentProject && project.name === currentProject ? 35 : 0)
        + PASSAGE_SCORE_MAX
      candidates.push({ entry, project, position: [projectIndex, 1, entry.index, 0],
        row: { score: bound, timestamp: projectSearchTimestamp(project), project: project.name } })
    }
  }
  // Files in the order their best possible row would sort. Once the page is
  // full and its last row sorts before the next file's best possible row, no
  // file left can place a row on it, so their passages are never computed.
  // The page is the one sorting every row would give.
  candidates.sort(compareFound)
  let page = found.sort(compareFound).slice(0, limit)
  for (const candidate of candidates) {
    if (page.length >= limit && compareFound(page[limit - 1], candidate) < 0) break
    const { entry, project } = candidate
    let at = performance.now()
    if (entry.blob) entry.text = indexed.text(entry.blob)
    phases.readFiles += 1
    phases.bytes += entry.text.length
    const hay = `${entry.title || ''} ${entry.label || ''} ${entry.text || ''}`.toLowerCase()
    const matched = terms.every(term => hay.includes(term))
    const score = matched ? documentSearchScore(entry, q, terms, currentProject) : 0
    phases.matchMs += performance.now() - at
    if (score <= 0) continue
    phases.matchedFiles += 1
    at = performance.now()
    const timestamp = projectSearchTimestamp(project)
    // The places in the file, not the file: up to three passages each, at
    // their line, with the page a card of that place shows.
    const passages = documentPassages(entry.text, terms, q.toLowerCase(), 3)
    if (passages.length === 0) { phases.passagesMs += performance.now() - at; continue }
    if (pages === null || pagesFor !== entry.project) { pages = readProjectPages(entry.project); pagesFor = entry.project }
    const cardPage = entry.file ? cardPageFor(entry.project, entry.file, pages) : null
    const fileRows = []
    for (const [passageIndex, passage] of passages.entries()) {
      const snippet = documentSearchExcerpt(passage.text, q, terms)
      fileRows.push({ position: [candidate.position[0], 1, entry.index, passageIndex], row: {
        source: 'project',
        type: 'document_content',
        id: `document:${entry.project}:${entry.sourceKind}:${entry.page || entry.file || entry.index}:${passage.line}`,
        timestamp,
        project: entry.project,
        doc: entry.project,
        title: entry.title || entry.project,
        text: snippet,
        snippet,
        page: entry.page,
        file: entry.file || null,
        line: passage.line,
        endLine: passage.endLine,
        cardUrl: cardPage ? `/docs/${entry.project}/${cardPage}` : null,
        label: `${entry.label}:${passage.line}`,
        anchor: entry.anchor,
        sourceKind: entry.sourceKind,
        score: score + passage.score,
      } })
    }
    phases.rows += fileRows.length
    page = page.concat(fileRows).sort(compareFound).slice(0, limit)
    phases.passagesMs += performance.now() - at
  }
  phases.rows += found.length
  recordSlowDocumentSearch(phases, { terms: terms.length, queryChars: q.length, limit, bounded: !!(since || before) })
  return page.map(item => item.row)
}

// The fleet store's [slowquery] logger wraps SQLite statements only, and this
// search reads files, so a slow document search named nothing. One line per
// search over the threshold: where the time went and how much was read. Counts
// and timings only; never the query text or a path.
const DOCUMENT_SEARCH_SLOW_MS = Number(process.env.TLDA_DOCUMENT_SEARCH_SLOW_MS || 250)
function recordSlowDocumentSearch(phases, shape) {
  const { startedAt, ...counts } = phases
  const ms = performance.now() - startedAt
  if (ms < DOCUMENT_SEARCH_SLOW_MS) return
  const round = value => Number(value.toFixed(1))
  const entry = { ts: new Date().toISOString(), kind: 'document-search', ms: round(ms), ...shape }
  for (const [key, value] of Object.entries(counts)) entry[key] = key.endsWith('Ms') ? round(value) : value
  console.warn(`[slowquery] document-search ${JSON.stringify(entry)}`)
  appendSlowQueryLine(entry, 'document-search')
}

function migrateLegacyProjectMetadata() {
  if (!existsSync(projectsDir)) return
  for (const name of readdirSync(projectsDir)) {
    const projectPath = join(projectsDir, name, 'project.json')
    if (!existsSync(projectPath)) continue
    let project
    try {
      project = JSON.parse(readFileSync(projectPath, 'utf8'))
    } catch {
      continue
    }
    if (Array.isArray(project.clientSourceManifest) && count.get(name).count === 0) {
      seed(name, normalizeSourceManifest(project.clientSourceManifest, sourceManifestContext(project)))
    }
    if (Object.hasOwn(project, 'clientSourceManifest') || Object.hasOwn(project, 'parentProject')) {
      delete project.clientSourceManifest
      delete project.parentProject
      writeFileSync(projectPath, JSON.stringify(project, null, 2))
    }
  }
}

function readProject(project) {
  const projectPath = join(projectsDir, project, 'project.json')
  if (!existsSync(projectPath)) return null
  try {
    return JSON.parse(readFileSync(projectPath, 'utf8'))
  } catch {
    return null
  }
}

function listProjects() {
  if (!existsSync(projectsDir)) return []
  return readdirSync(projectsDir)
    .map(readProject)
    .filter(Boolean)
}

// A name with its own project.json is itself; any other is looked up in
// every project's former names (project-former-names.mjs).
function resolveProjectName(name) {
  if (readProject(name)?.name === name) return { current: name, former: false }
  return resolveFromProjects(listProjects(), name)
}

function snapshotModifiedAt(project) {
  const snapshot = join(projectsDir, project, 'sync-snapshot.json')
  if (!existsSync(snapshot)) return null
  try {
    return statSync(snapshot).mtime.toISOString()
  } catch {
    return null
  }
}

function projectMeta() {
  return Object.fromEntries(listProjects().map(project => {
    const lastAnnotated = snapshotModifiedAt(project.name)
    return [
      project.name,
      {
        ...(project.lastBuild && { lastBuild: project.lastBuild }),
        ...(lastAnnotated && { lastAnnotated }),
      },
    ]
  }))
}

function updateProject(projectName, updates, condition = null) {
  const project = readProject(projectName)
  if (!project) throw new Error(`Project "${projectName}" not found`)
  // This worker handles one message at a time, so the comparison and the
  // write below cannot be split by another metadata update.
  for (const [field, expected] of Object.entries(condition?.expected || {})) {
    if (!isDeepStrictEqual(project[field], expected)) {
      throw new Error(`${projectName}: ${field} changed while its book action was pending; project metadata was preserved`)
    }
  }
  const documentRoots = Object.hasOwn(updates, 'documentRoots')
    ? normalizeDocumentRoots(updates.documentRoots, { existing: project.documentRoots })
    : null
  Object.assign(project, updates, documentRoots ? { documentRoots } : {})
  delete project.parentProject
  // A project has no format or main file of its own (project-store.mjs
  // RETIRED_PROJECT_FIELDS); a record written before that drops them here.
  for (const field of ['format', 'mainFile', 'sourceFormat', 'renderer', 'documentFormat', 'renderedFormat']) delete project[field]
  writeFileSync(join(projectsDir, projectName, 'project.json'), JSON.stringify(project, null, 2))
  return project
}

if (!searchOnly) migrateLegacyProjectMetadata()

function checkpointProjectPart(payload) {
  const { nowValue, ...options } = payload || {}
  return checkpointProjectPartWriteback({
    ...options,
    ...(nowValue ? { now: () => nowValue } : {}),
  })
}

parentPort.postMessage({ kind: 'ready' })

parentPort.on('message', (message) => {
  if (message.kind === 'close') {
    db?.close()
    parentPort.postMessage({ id: message.id, result: true })
    return
  }
  try {
    const result = message.method === 'list-projects'
      ? listProjects()
      : message.method === 'project-meta'
        ? projectMeta()
      : message.method === 'read-project'
        ? readProject(message.project)
      : message.method === 'resolve-project-name'
        ? resolveProjectName(message.project)
      : message.method === 'rename-project'
        ? renameProjectFilesRows(db, message.project, message.to)
        : message.method === 'update-project'
          ? updateProject(message.project, message.updates, message.condition)
          : message.method === 'read'
            ? read.all(message.project).map(row => row.path)
            : message.method === 'replace'
              ? (replace(message.project, message.paths), true)
              : message.method === 'searchContent'
                ? searchContent(message.query, message.options)
              : message.method === 'documentAssociations'
                  ? documentAssociations(message.project, message.documents)
                  : message.method === 'checkpoint-project-part'
                    ? checkpointProjectPart(message.payload)
                : (() => { throw new Error(`unknown project-files method: ${message.method}`) })()
    parentPort.postMessage({ id: message.id, result })
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      error: { message: error?.message || String(error), stack: error?.stack },
    })
  }
})

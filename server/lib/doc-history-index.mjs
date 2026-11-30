/**
 * The historical document index: every version of every project's documents,
 * searchable as text (Search Part 4, branch 1).
 *
 * WHAT IT IS. Derived tables in their own SQLite file beside fleet.db
 * (`doc-history.db`, doc-history-store.mjs), fed from each project's shadow
 * repo, which stays the only source of truth. Deleting the file and re-running
 * the backfill rebuilds it; fleet.db is not involved.
 *
 *   doc_versions     one row per indexed shadow commit: project, its position
 *                    in the project's first-parent history (seq), hash, time.
 *   doc_blobs        every document blob seen, so a blob is read once.
 *   doc_blocks       distinct paragraph text, deduplicated by content hash,
 *                    with doc_blocks_fts over it (trigram, as events_fts).
 *   doc_blob_blocks  which paragraphs a blob holds, at which lines.
 *   doc_presence     the span of versions a file held a blob: first_seq, and
 *                    last_seq/removed_seq once it changed or went away. An
 *                    open span (last_seq NULL) is the file as it is now, so a
 *                    build that leaves a file alone writes nothing for it. The
 *                    first and last build, their times and the build count are
 *                    read through doc_versions.
 *
 * A paragraph is the block the current document search uses
 * (`documentBlocks`), and the files are the ones it searches
 * (`isDocumentSearchPath`), so a hit in an old version is the same kind of
 * place as a hit in the current one.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

import { documentBlocks, documentSearchExcerpt } from '../../shared/document-passages.mjs'
import { isDocumentSearchPath, MAX_DOCUMENT_SEARCH_FILE_BYTES } from '../../shared/document-search-files.mjs'
import { ftsQueryTerms } from '../../shared/fts-query.mjs'
import { documentProjectMatch } from '../../shared/fleet-search-query.mjs'

export const DOC_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS doc_versions (
    project TEXT NOT NULL,
    seq INTEGER NOT NULL,
    hash TEXT NOT NULL,
    ts TEXT NOT NULL,
    PRIMARY KEY (project, seq)
  );
  CREATE TABLE IF NOT EXISTS doc_blobs (
    blob TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    blocks INTEGER NOT NULL,
    skipped TEXT
  );
  CREATE TABLE IF NOT EXISTS doc_blocks (
    id INTEGER PRIMARY KEY,
    text_hash TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS doc_blocks_fts USING fts5(
    text,
    content='doc_blocks',
    content_rowid='id',
    tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS doc_blocks_ai AFTER INSERT ON doc_blocks BEGIN
    INSERT INTO doc_blocks_fts(rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS doc_blocks_ad AFTER DELETE ON doc_blocks BEGIN
    INSERT INTO doc_blocks_fts(doc_blocks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
  CREATE TABLE IF NOT EXISTS doc_blob_blocks (
    blob TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    block_id INTEGER NOT NULL,
    PRIMARY KEY (blob, start_line)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_doc_blob_blocks_block ON doc_blob_blocks(block_id);
  CREATE TABLE IF NOT EXISTS doc_presence (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    file TEXT NOT NULL,
    blob TEXT NOT NULL,
    first_seq INTEGER NOT NULL,
    last_seq INTEGER,
    removed_seq INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_doc_presence_open ON doc_presence(project, file) WHERE last_seq IS NULL;
  CREATE INDEX IF NOT EXISTS idx_doc_presence_blob ON doc_presence(blob, project);
`

// ---------------------------------------------------------------------------
// Store side: synchronous SQLite on the doc-history.db connection
// (doc-history-store.mjs), held by the fleet search child.
// ---------------------------------------------------------------------------

const textHash = text => createHash('sha1').update(text).digest('hex')

export function docHistoryState(db, project) {
  return db.prepare(`SELECT seq, hash, ts,
    (SELECT COUNT(*) FROM doc_versions WHERE project = ?) AS versions
    FROM doc_versions WHERE project = ? ORDER BY seq DESC LIMIT 1`).get(project, project) || null
}

export function docBlobsKnown(db, blobs) {
  const known = []
  const stmt = db.prepare('SELECT 1 FROM doc_blobs WHERE blob = ?')
  for (const blob of new Set(blobs || [])) if (stmt.get(blob)) known.push(blob)
  return known
}

/** Forget one project's versions and spans, so a backfill can rebuild them. */
export function clearDocHistoryProject(db, project) {
  return db.transaction(() => {
    const presence = db.prepare('DELETE FROM doc_presence WHERE project = ?').run(project).changes
    const versions = db.prepare('DELETE FROM doc_versions WHERE project = ?').run(project).changes
    return { project, presence, versions }
  })()
}

/**
 * Record one shadow commit. `mode: 'diff'` carries the changed files against
 * the previous indexed version (which must be seq - 1); `mode: 'tree'` carries
 * the whole document tree, for the first version indexed or after a gap.
 */
export function recordDocVersion(db, payload) {
  const { project, seq, hash, ts, mode, changes = [], tree = [], blobs = [] } = payload || {}
  if (!project || !Number.isSafeInteger(seq) || seq < 1 || !hash || !ts) {
    throw new Error(`recordDocVersion needs project, seq, hash and ts; got ${JSON.stringify({ project, seq, hash, ts })}`)
  }
  if (mode !== 'diff' && mode !== 'tree') throw new Error(`recordDocVersion mode must be 'diff' or 'tree', got ${JSON.stringify(mode)}`)
  // IMMEDIATE: it reads the newest version and then writes after it, and
  // another search child may be writing another project's version to the
  // same file; taking the write lock first makes it wait for that one
  // instead of failing at its first write.
  return db.transaction(() => {
    const existing = db.prepare('SELECT hash FROM doc_versions WHERE project = ? AND seq = ?').get(project, seq)
    if (existing) {
      if (existing.hash === hash) return { status: 'already-indexed', project, seq, hash }
      throw new Error(`the document history index holds ${existing.hash} at position ${seq} of ${project}, not ${hash}: `
        + `the shadow history was rewritten after it was indexed. clearDocHistoryProject('${project}') and backfill it again.`)
    }
    const last = docHistoryState(db, project)
    if (last && last.seq > seq) {
      throw new Error(`the document history index for ${project} is already at position ${last.seq} (${last.hash}); `
        + `position ${seq} (${hash}) arrived after it. Versions are indexed oldest first.`)
    }
    if (mode === 'diff' && (!last || last.seq !== seq - 1)) {
      throw new Error(`a diff for ${project} position ${seq} needs position ${seq - 1} indexed; the index is at `
        + `${last ? `${last.seq} (${last.hash})` : 'nothing'}. Send the whole tree instead.`)
    }

    const insertBlob = db.prepare('INSERT OR IGNORE INTO doc_blobs (blob, bytes, blocks, skipped) VALUES (?, ?, ?, ?)')
    const findBlock = db.prepare('SELECT id FROM doc_blocks WHERE text_hash = ?')
    const insertBlock = db.prepare('INSERT INTO doc_blocks (text_hash, text) VALUES (?, ?)')
    const insertBlobBlock = db.prepare('INSERT OR IGNORE INTO doc_blob_blocks (blob, start_line, end_line, block_id) VALUES (?, ?, ?, ?)')
    let newBlobs = 0
    let newBlocks = 0
    for (const blob of blobs) {
      const blocks = blob.blocks || []
      if (insertBlob.run(blob.blob, blob.bytes || 0, blocks.length, blob.skipped || null).changes === 0) continue
      newBlobs++
      for (const block of blocks) {
        const key = textHash(block.text)
        let id = findBlock.get(key)?.id
        if (id == null) {
          id = insertBlock.run(key, block.text).lastInsertRowid
          newBlocks++
        }
        insertBlobBlock.run(blob.blob, block.start, block.end, id)
      }
    }

    db.prepare('INSERT INTO doc_versions (project, seq, hash, ts) VALUES (?, ?, ?, ?)').run(project, seq, hash, ts)

    const open = db.prepare('INSERT INTO doc_presence (project, file, blob, first_seq) VALUES (?, ?, ?, ?)')
    const close = db.prepare(
      'UPDATE doc_presence SET last_seq = ?, removed_seq = ? WHERE project = ? AND file = ? AND blob = ? AND last_seq IS NULL',
    )
    let opened = 0
    let closed = 0
    if (mode === 'diff') {
      for (const change of changes) {
        if (change.oldBlob) closed += close.run(seq - 1, seq, project, change.file, change.oldBlob).changes
        if (change.newBlob) { open.run(project, change.file, change.newBlob, seq); opened++ }
      }
    } else {
      const want = new Map(tree.map(entry => [entry.file, entry.blob]))
      const spans = db.prepare('SELECT file, blob FROM doc_presence WHERE project = ? AND last_seq IS NULL').all(project)
      const kept = new Set()
      for (const span of spans) {
        if (want.get(span.file) === span.blob) { kept.add(span.file); continue }
        // Present at the last indexed version; gone or changed by this one.
        closed += close.run(last ? last.seq : seq - 1, seq, project, span.file, span.blob).changes
      }
      for (const [file, blob] of want) {
        if (kept.has(file)) continue
        open.run(project, file, blob, seq)
        opened++
      }
    }
    return { status: 'indexed', project, seq, hash, mode, opened, closed, newBlobs, newBlocks }
  }).immediate()
}

const QUARTO_PAGE = /\.(qmd|md|markdown|rmd)$/i

/**
 * The page of `file` as it was at `hash`, through the existing history route
 * (`/docs/<p>/history/shadow-<h7>/quarto/<page>`). Only Quarto and Markdown
 * sources have that route; anything else answers null and its row names the
 * version instead.
 */
export function pinnedDocPage(project, hash, file) {
  if (!project || !hash || !QUARTO_PAGE.test(String(file || ''))) return null
  const page = String(file).replace(QUARTO_PAGE, '.html').split('/').map(encodeURIComponent).join('/')
  return `/docs/${encodeURIComponent(project)}/history/shadow-${String(hash).slice(0, 7)}/quarto/${page}`
}

export function pinnedDocUrl(project, hash, file, line) {
  const page = pinnedDocPage(project, hash, file)
  return page ? `${page}${line ? `#L${line}` : ''}` : null
}

const shortDate = ts => String(ts || '').slice(0, 16).replace('T', ' ')

/**
 * Passages in any indexed version that hold every term of `query`.
 *
 * One row per place (project, file, paragraph): `versionStatus: 'now'` when a
 * file holds it in the newest indexed version, otherwise `'removed'` with the
 * version it disappeared in. Every row names the last version that held it and,
 * for Quarto/Markdown, the pinned page link of that version.
 *
 * `headsFor` asks for the newest indexed version of those projects as well, so
 * a caller can pin rows it found elsewhere (the current-source scan).
 */
export function searchDocHistory(db, query, options = {}) {
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 50
  const candidateLimit = Number(options.candidateLimit) > 0 ? Math.floor(Number(options.candidateLimit)) : 2000
  const project = options.project ? String(options.project) : null
  const since = options.since ? String(options.since) : null
  const before = options.before ? String(options.before) : null
  const phrase = String(query || '').replace(/\s+/g, ' ').trim().toLowerCase()
  const terms = ftsQueryTerms(phrase).map(term => term.replace(/""/g, '"'))
  // Trigram matches substrings of three characters or more; shorter terms are
  // checked against the text below instead.
  const ftsTerms = terms.filter(term => [...term].length >= 3)
  const heads = {}
  const headStmt = db.prepare('SELECT seq, hash, ts FROM doc_versions WHERE project = ? ORDER BY seq DESC LIMIT 1')
  const headOf = name => {
    if (!Object.hasOwn(heads, name)) heads[name] = headStmt.get(name) || null
    return heads[name]
  }
  for (const name of options.headsFor || []) headOf(String(name))
  if (!ftsTerms.length) return { rows: [], heads, candidates: 0 }

  let projects = project ? [project] : null
  if (options.projectFilter) {
    const names = projects || db.prepare('SELECT DISTINCT project FROM doc_presence').all().map(row => row.project)
    projects = names.filter(name => documentProjectMatch(options.projectFilter, name) !== false)
    if (!projects.length) return { rows: [], heads, candidates: 0 }
  }
  const projectParams = projects ? [JSON.stringify(projects)] : []
  const projectSql = projects ? 'p.project IN (SELECT value FROM json_each(?))' : null

  const ftsQuery = ftsTerms.map(term => `"${term.replace(/"/g, '""')}"`).join(' ')
  const projectPredicate = projectSql ? `EXISTS (
    SELECT 1 FROM doc_blob_blocks bb JOIN doc_presence p ON p.blob = bb.blob
    WHERE bb.block_id = b.id AND ${projectSql}
  )` : null
  const blocks = db.prepare(
    `SELECT b.id, b.text FROM doc_blocks b JOIN doc_blocks_fts ON b.id = doc_blocks_fts.rowid
      WHERE doc_blocks_fts MATCH ? ${projectPredicate ? `AND ${projectPredicate}` : ''} LIMIT ?`,
  ).all(ftsQuery, ...projectParams, candidateLimit)
  const matched = new Map()
  for (const block of blocks) {
    const lower = block.text.toLowerCase()
    if (terms.every(term => lower.includes(term))) matched.set(block.id, block.text)
  }
  if (!matched.size) return { rows: [], heads, candidates: blocks.length }

  const ids = [...matched.keys()]
  const spans = []
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    // A paragraph common to many files and versions (a fence, a proof end)
    // joins to more rows than a spread call takes as arguments.
    const rows = db.prepare(
      `SELECT bb.block_id, bb.start_line, bb.end_line, p.project, p.file, p.first_seq, p.last_seq, p.removed_seq
         FROM doc_blob_blocks bb JOIN doc_presence p ON p.blob = bb.blob
        WHERE bb.block_id IN (${chunk.map(() => '?').join(',')})${projectSql ? ` AND ${projectSql}` : ''}`,
    ).all(...chunk, ...projectParams)
    for (const row of rows) spans.push(row)
  }

  const places = new Map()
  for (const span of spans) {
    const key = `${span.project}\0${span.file}\0${span.block_id}`
    let place = places.get(key)
    if (!place) places.set(key, place = { project: span.project, file: span.file, blockId: span.block_id, spans: [] })
    place.spans.push(span)
  }

  const versionStmt = db.prepare('SELECT seq, hash, ts FROM doc_versions WHERE project = ? AND seq = ?')
  const versionAt = (name, seq) => (seq == null ? null : versionStmt.get(name, seq) || null)
  const rows = []
  for (const place of places.values()) {
    const head = headOf(place.project)
    if (!head) continue
    const open = place.spans.find(span => span.last_seq == null)
    const latest = open || place.spans.reduce((a, b) => (b.last_seq > a.last_seq ? b : a))
    const lastSeq = open ? head.seq : latest.last_seq
    const firstSeq = place.spans.reduce((min, span) => Math.min(min, span.first_seq), Infinity)
    const builds = place.spans.reduce((n, span) => n + ((span.last_seq ?? head.seq) - span.first_seq + 1), 0)
    const first = versionAt(place.project, firstSeq)
    const last = open ? head : versionAt(place.project, lastSeq)
    const removedIn = open ? null : versionAt(place.project, latest.removed_seq)
    if (!first || !last) continue
    // A place matches a date bound when it was present at some time inside it.
    if (since && last.ts < since) continue
    if (before && first.ts >= before) continue
    const text = matched.get(place.blockId)
    const snippet = documentSearchExcerpt(text, phrase, terms)
    const line = latest.start_line
    const status = open ? 'now' : 'removed'
    const historyUrl = pinnedDocUrl(place.project, last.hash, place.file, line)
    const where = `${place.file}:${line}`
    const label = open
      ? `${where} · NOW · unchanged since ${first.hash.slice(0, 7)} (${shortDate(first.ts)})`
      : `${where} · REMOVED in ${removedIn ? `${removedIn.hash.slice(0, 7)} (${shortDate(removedIn.ts)})` : 'an unindexed version'}`
        + ` · present in ${builds} build${builds === 1 ? '' : 's'}, ${shortDate(first.ts)} → ${shortDate(last.ts)}`
    rows.push({
      source: 'project',
      type: 'document_content',
      id: `document-history:${place.project}:${place.file}:${place.blockId}`,
      timestamp: last.ts,
      project: place.project,
      doc: place.project,
      title: place.project,
      text: snippet,
      snippet,
      page: null,
      file: place.file,
      line,
      endLine: latest.end_line,
      // A removed place opens at the last version that held it.
      cardUrl: pinnedDocPage(place.project, last.hash, place.file),
      label,
      anchor: null,
      sourceKind: 'history',
      versionStatus: status,
      firstVersion: { hash: first.hash, ts: first.ts },
      lastVersion: { hash: last.hash, ts: last.ts },
      removedIn: removedIn ? { hash: removedIn.hash, ts: removedIn.ts } : null,
      builds,
      historyUrl,
      score: (phrase && text.toLowerCase().replace(/\s+/g, ' ').includes(phrase) ? 80 : 0) + (open ? 40 : 0),
    })
  }
  rows.sort((a, b) => (b.score - a.score) || String(b.timestamp).localeCompare(String(a.timestamp)) || a.id.localeCompare(b.id))
  return { rows: rows.slice(0, limit), heads, candidates: blocks.length }
}

/**
 * The documents of `projects` as they are now, for the current-source search:
 * each file present in its project's newest indexed version whose text holds
 * every term of three characters or more. Shorter terms cannot be matched by
 * the trigram index, so they narrow nothing here; the caller checks every term
 * against the text. With no term of three characters, every present file of
 * those projects is returned.
 *
 * `text(blob)` rebuilds a file's text from its indexed paragraphs at their own
 * lines, for the files the caller reads. The text differs from the file only
 * where the file has lines of whitespace, which come back empty:
 * `documentBlocks` treats both as the break between paragraphs, so the
 * paragraphs, their lines and the passages are the same.
 */
// The current files of the projects in json array ?1 holding a paragraph that
// matches FTS query ?2. The join order and the unary `+` are the point: the
// open spans drive it, each one's paragraphs are read by its blob, and the
// matching paragraph ids are a set looked up rather than a list walked.
export const CURRENT_FILES_CONTAINING_SQL = `SELECT DISTINCT p.project, p.file, p.blob
         FROM doc_presence p INDEXED BY idx_doc_presence_open
         CROSS JOIN doc_blob_blocks bb ON bb.blob = p.blob
        WHERE p.last_seq IS NULL AND p.project IN (SELECT value FROM json_each(?))
          AND +bb.block_id IN (SELECT rowid FROM doc_blocks_fts WHERE doc_blocks_fts MATCH ?)`

export function currentDocumentFiles(db, { projects = [], terms = [] } = {}) {
  const paragraphs = db.prepare(
    `SELECT bb.start_line, b.text FROM doc_blob_blocks bb JOIN doc_blocks b ON b.id = bb.block_id
      WHERE bb.blob = ? ORDER BY bb.start_line`,
  )
  const text = blob => {
    const lines = []
    for (const { start_line: start, text: paragraph } of paragraphs.iterate(blob)) {
      while (lines.length < start - 1) lines.push('')
      for (const line of paragraph.split('\n')) lines.push(line)
    }
    return lines.join('\n')
  }
  if (!projects.length) return { files: [], indexed: [], text }
  const scope = JSON.stringify([...new Set(projects)])
  // Which of them the index has a version of at all: a project it never
  // indexed has no current files here, which is not the same as none matching.
  const indexed = db.prepare('SELECT DISTINCT project FROM doc_versions WHERE project IN (SELECT value FROM json_each(?))')
    .all(scope).map(row => row.project)
  const ftsTerms = [...new Set(terms)].filter(term => [...term].length >= 3)
  let files = null
  if (ftsTerms.length) {
    // Driven from the current files, never from the matches: a common
    // trigram matches paragraphs in every version ever indexed, and joining
    // each of those to every blob and span that held it before keeping the
    // open ones did not finish in 60 s for `the` on testing (2026-11-30). The
    // matching paragraph ids are read once, as a set the current paragraphs
    // are looked up in.
    const containing = db.prepare(CURRENT_FILES_CONTAINING_SQL)
    for (const term of ftsTerms) {
      const found = new Map()
      for (const row of containing.iterate(scope, `"${term.replace(/"/g, '""')}"`)) {
        const key = `${row.project}\0${row.file}`
        if (!files || files.has(key)) found.set(key, row)
      }
      files = found
      if (!files.size) return { files: [], indexed, text }
    }
  } else {
    files = new Map()
    const present = db.prepare(
      'SELECT project, file, blob FROM doc_presence WHERE last_seq IS NULL AND project IN (SELECT value FROM json_each(?))',
    )
    for (const row of present.iterate(scope)) files.set(`${row.project}\0${row.file}`, row)
  }
  const out = [...files.values()].map(({ project, file, blob }) => ({ project, file, blob }))
  out.sort((a, b) => a.project.localeCompare(b.project) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { files: out, indexed, text }
}

/**
 * The rows `type:document` answers: the current-source rows the document scan
 * found, each marked NOW and pinned to its project's newest indexed version,
 * plus the index's REMOVED places. An index NOW place the scan also found is
 * the same place and folds into the scan row; one the scan did not reach is
 * kept as it is. REMOVED rows keep at least half the page when there are
 * enough of them, so a page full of current hits cannot hide where a passage
 * went.
 */
export function withDocumentHistory(scanRows, history, limit = 50) {
  const historyRows = history?.rows || []
  const heads = history?.heads || {}
  const nowIndex = historyRows.filter(row => row.versionStatus === 'now')
  const removed = historyRows.filter(row => row.versionStatus === 'removed')
  const folded = new Set()
  const now = []
  for (const row of scanRows) {
    const line = Number(row.line) || 0
    const endLine = Number(row.endLine) || line
    const match = nowIndex.find(place => !folded.has(place.id)
      && place.project === row.project && place.file === row.file
      && place.line <= endLine && line <= (place.endLine || place.line))
    if (match) folded.add(match.id)
    const head = heads[row.project]
    const pinned = match?.lastVersion || (head ? { hash: head.hash, ts: head.ts } : null)
    now.push({
      ...row,
      label: `${row.label || row.file || row.project} · NOW`,
      versionStatus: 'now',
      ...(match ? { firstVersion: match.firstVersion, builds: match.builds } : {}),
      lastVersion: pinned,
      removedIn: null,
      historyUrl: pinned && row.file ? pinnedDocUrl(row.project, pinned.hash, row.file, row.line) : null,
    })
  }
  for (const place of nowIndex) if (!folded.has(place.id)) now.push(place)
  const removedKeep = Math.min(removed.length, Math.max(limit - now.length, Math.ceil(limit / 2)))
  return [...now.slice(0, limit - removedKeep), ...removed.slice(0, removedKeep)]
}

// ---------------------------------------------------------------------------
// Feeder side: reads a shadow repo with git and splits its blobs into
// paragraphs. It runs in the fleet search child, not the server's main thread;
// the server only queues `{ project, hash }` (feedVersionCommitted).
// ---------------------------------------------------------------------------

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }

function git(repoDir, args, { encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: repoDir, env: GIT_ENV, encoding, maxBuffer: 1 << 30 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `git ${args.join(' ')} in ${repoDir} failed: ${String(stderr || '').trim() || error.message}`
        reject(error)
      } else resolve(stdout)
    })
  })
}

/**
 * Blob sizes for `ids`, read with one `git cat-file --batch-check`: no
 * content crosses, so blobs over the skip threshold are never read.
 * Missing ids are absent from the map.
 */
export function blobSizes(repoDir, ids) {
  const wanted = [...new Set(ids)]
  if (!wanted.length) return Promise.resolve(new Map())
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { cwd: repoDir, env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`git cat-file --batch-check in ${repoDir} exited ${code}: ${stderr.trim()}`))
      const sizes = new Map()
      for (const line of stdout.split('\n')) {
        const [id, size] = line.trim().split(' ')
        if (id && size && size !== 'missing') sizes.set(id, Number(size))
      }
      resolve(sizes)
    })
    child.stdin.end(`${wanted.join('\n')}\n`)
  })
}

/** Blob contents for `ids`, read with one `git cat-file --batch`. */
export function readBlobs(repoDir, ids) {
  const wanted = [...new Set(ids)]
  if (!wanted.length) return Promise.resolve(new Map())
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoDir, env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []
    let stderr = ''
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`git cat-file --batch in ${repoDir} exited ${code}: ${stderr.trim()}`))
      const out = Buffer.concat(chunks)
      const blobs = new Map()
      let at = 0
      while (at < out.length) {
        const eol = out.indexOf(10, at)
        const header = out.subarray(at, eol).toString('utf8').split(' ')
        if (header[1] === 'missing') { at = eol + 1; continue }
        const size = Number(header[2])
        blobs.set(header[0], out.subarray(eol + 1, eol + 1 + size))
        at = eol + 1 + size + 1
      }
      resolve(blobs)
    })
    child.stdin.end(`${wanted.join('\n')}\n`)
  })
}

const isTextBlobMode = mode => mode === '100644' || mode === '100755'

function parseDiffTree(out) {
  const parts = out.split('\0')
  const changes = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]
    const file = parts[i + 1]
    if (!meta.startsWith(':')) continue
    const [oldMode, newMode, oldBlob, newBlob] = meta.slice(1).split(' ')
    if (!isDocumentSearchPath(file)) continue
    const change = {
      file,
      oldBlob: isTextBlobMode(oldMode) && !/^0+$/.test(oldBlob) ? oldBlob : null,
      newBlob: isTextBlobMode(newMode) && !/^0+$/.test(newBlob) ? newBlob : null,
    }
    if (change.oldBlob || change.newBlob) changes.push(change)
  }
  return changes
}

function parseLsTree(out) {
  const tree = []
  for (const record of out.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    const [mode, type, blob] = record.slice(0, tab).split(' ')
    const file = record.slice(tab + 1)
    if (type === 'blob' && isTextBlobMode(mode) && isDocumentSearchPath(file)) tree.push({ file, blob })
  }
  return tree
}

function blobRecord(blob, bytes) {
  if (!bytes) return { blob, bytes: 0, blocks: [], skipped: 'missing' }
  if (bytes.length > MAX_DOCUMENT_SEARCH_FILE_BYTES) return { blob, bytes: bytes.length, blocks: [], skipped: 'too-large' }
  if (bytes.includes(0)) return { blob, bytes: bytes.length, blocks: [], skipped: 'binary' }
  const blocks = documentBlocks(bytes.toString('utf8')).map(block => ({ start: block.start, end: block.end, text: block.text }))
  return { blob, bytes: bytes.length, blocks, skipped: null }
}

/**
 * Index one shadow commit of `project` against the newest indexed version:
 * a `git diff-tree` against its parent when that parent is the newest indexed
 * version, otherwise (first version indexed, or a gap) the whole tree. Only
 * blobs the index has not seen are read.
 */
export async function indexShadowCommit({ project, repoDir, hash = 'HEAD', store }) {
  const [full, parents, committedAt] = (await git(repoDir, ['log', '-1', '--format=%H%x00%P%x00%cI', hash])).trim().split('\0')
  // UTC, so the date bounds compare as strings the way every other row's do.
  const ts = new Date(committedAt).toISOString()
  const seq = Number((await git(repoDir, ['rev-list', '--count', '--first-parent', full])).trim())
  const state = await store.docHistoryState(project)
  if (state && state.seq === seq && state.hash === full) return { status: 'already-indexed', project, seq, hash: full }
  const parent = parents.split(' ').filter(Boolean)[0] || null
  const diffable = !!(state && parent && state.seq === seq - 1 && state.hash === parent)
  let changes = []
  let tree = []
  let newBlobIds
  if (diffable) {
    changes = parseDiffTree(await git(repoDir, ['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', parent, full]))
    newBlobIds = changes.map(change => change.newBlob).filter(Boolean)
  } else {
    tree = parseLsTree(await git(repoDir, ['ls-tree', '-r', '-z', full]))
    newBlobIds = tree.map(entry => entry.blob)
  }
  const known = new Set(await store.docBlobsKnown([...new Set(newBlobIds)]))
  const unseen = [...new Set(newBlobIds)].filter(blob => !known.has(blob))
  // Size before read: blobs over the skip threshold are recorded from the
  // probe alone, never read in full — the skipped-large blobs of a big
  // project (dot-claude) cost minutes of git I/O when read.
  const sizes = await blobSizes(repoDir, unseen)
  const toRead = unseen.filter(blob => (sizes.get(blob) ?? 0) <= MAX_DOCUMENT_SEARCH_FILE_BYTES)
  const contents = await readBlobs(repoDir, toRead)
  const blobs = unseen.map(blob => {
    const size = sizes.get(blob)
    if (size == null) return { blob, bytes: 0, blocks: [], skipped: 'missing' }
    if (size > MAX_DOCUMENT_SEARCH_FILE_BYTES) return { blob, bytes: size, blocks: [], skipped: 'too-large' }
    return blobRecord(blob, contents.get(blob))
  })
  return store.recordDocVersion({ project, seq, hash: full, ts, mode: diffable ? 'diff' : 'tree', changes, tree, blobs })
}

// Projects a backfill is walking right now, in this process. A version
// committed meanwhile is left to the backfill, which walks to the tip it finds
// when it gets there; indexing it out of order would be refused.
const backfilling = new Set()

// The same ordering backs per-project feeds and each client's write
// submissions. Waiting here precedes timed transport admission.
const feedChains = new Map()

// Each caller receives its own failure; a failed write must not strand the
// following work. The chain's entry goes away when its last caller settles.
export function chainDocumentHistory(key, work) {
  const previous = feedChains.get(key) || Promise.resolve()
  const run = previous.catch(() => {}).then(work)
  feedChains.set(key, run)
  run.finally(() => { if (feedChains.get(key) === run) feedChains.delete(key) }).catch(() => {})
  return run
}

/**
 * The feeder: called once a build has recorded a shadow commit. It queues the
 * version behind the project's earlier ones and returns at once; `index(job)`
 * does the work when its turn comes. The server passes the search child's
 * `indexDocVersion`, so git and the paragraph splitting run there.
 */
export function feedVersionCommitted(job, index = indexShadowCommit) {
  const { project, hash } = job
  return chainDocumentHistory(project, () => {
    if (backfilling.has(project)) return { status: 'deferred-to-backfill', project, hash }
    return index(job)
  })
}

/**
 * Fill one project's history, oldest unindexed commit first, with the feeder.
 * A complete prefix resumes as-is. An index that began at a later build (or
 * skipped a build) must replace its spans from the start; blob text is reused.
 * `maxVersions` lets the production caller yield the search child after each
 * commit rather than monopolizing it for the whole repository.
 */
export async function backfillShadowRepo({ project, repoDir, store, onVersion = null, maxVersions = Infinity }) {
  if (backfilling.has(project)) throw new Error(`a backfill of ${project} is already running in this process`)
  backfilling.add(project)
  try {
    const initial = await store.docHistoryState(project)
    if (initial && initial.versions !== initial.seq) await store.clearDocHistoryProject(project)
    let versions = 0
    for (;;) {
      const state = await store.docHistoryState(project)
      const range = state ? `${state.hash}..HEAD` : 'HEAD'
      let commits
      try {
        commits = (await git(repoDir, ['rev-list', '--reverse', '--first-parent', range])).split('\n').filter(Boolean)
      } catch (error) {
        // A shadow repo with no commits yet (no HEAD): nothing to index, not
        // a failure. Later passes already hold a state hash, so HEAD exists.
        if (!state && /unknown revision|ambiguous argument/.test(error?.message || '')) break
        throw error
      }
      if (!commits.length) break
      for (const hash of commits) {
        const result = await indexShadowCommit({ project, repoDir, hash, store })
        versions++
        onVersion?.(result)
        if (versions >= maxVersions) return { project, versions, more: true }
      }
    }
    return { project, versions }
  } finally {
    backfilling.delete(project)
  }
}

#!/usr/bin/env node
/**
 * Read-only estimate of the historical document index (Search Part 4) for the
 * real shadow history, before any backfill.
 *
 *   node bin/search-part4-estimate.mjs [--projects-dir <dir>] [--json] [--project <name>]...
 *
 * For each project's shadow repo (`<projects-dir>/<name>/shadow-repo`) it
 * sizes every commit's document files with git (`rev-list --objects`,
 * `cat-file --batch-check`), reads only the under-threshold ones
 * (`cat-file --batch`), and reports what `doc-history-index.mjs` would store:
 * distinct document blobs and their bytes, paragraph blocks, distinct
 * paragraph text, presence spans, and an estimated table + FTS size. Paragraph
 * text is deduplicated across all projects, as the index does.
 *
 * It writes nothing: no file, no database, no git ref or lock
 * (GIT_OPTIONAL_LOCKS=0, and only read commands are run). Its report goes to
 * stdout.
 *
 * The size is an estimate, not a measurement: per-row overheads below are
 * SQLite averages for rows of this shape, and the trigram FTS is taken as
 * three times its text, the factor the design note uses.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { documentBlocks } from '../shared/document-passages.mjs'
import { isDocumentSearchPath, MAX_DOCUMENT_SEARCH_FILE_BYTES } from '../shared/document-search-files.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Estimated bytes per row, beyond the text itself.
const ROW_BYTES = {
  docBlock: 60, // id, 40-char text hash, unique-index entry
  blobBlock: 70, // blob id, two lines, block id, primary key and block_id index
  presence: 120, // project, file, blob, three integers, two indexes
  blob: 70,
  version: 80,
}
const FTS_FACTOR = 3

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }

function parseArgs(argv) {
  const args = { projectsDir: process.env.PROJECTS_DIR || join(ROOT, 'server', 'projects'), json: false, projects: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--projects-dir') args.projectsDir = argv[++i]
    else if (arg === '--json') args.json = true
    else if (arg === '--project') args.projects.push(argv[++i])
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument ${JSON.stringify(arg)}; usage: node bin/search-part4-estimate.mjs [--projects-dir <dir>] [--json] [--project <name>]...`)
  }
  return args
}

function git(repoDir, args) {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd: repoDir, env: GIT_ENV, maxBuffer: 1 << 30 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.join(' ')} in ${repoDir} failed: ${String(stderr || '').trim() || error.message}`))
      else resolvePromise(stdout)
    })
  })
}

/** Blob sizes for `ids` with one `git cat-file --batch-check`: no content crosses. */
function eachBlobSize(repoDir, ids) {
  if (!ids.length) return Promise.resolve(new Map())
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { cwd: repoDir, env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new Error(`git cat-file --batch-check in ${repoDir} exited ${code}: ${stderr.trim()}`))
      else {
        const sizes = new Map()
        for (const line of stdout.split('\n')) {
          const [id, size] = line.trim().split(' ')
          if (id && size && size !== 'missing') sizes.set(id, Number(size))
        }
        resolvePromise(sizes)
      }
    })
    child.stdin.end(`${ids.join('\n')}\n`)
  })
}

/** Stream `git cat-file --batch` over `ids`, calling `onBlob(id, bytes)` per object. */
function eachBlob(repoDir, ids, onBlob) {
  if (!ids.length) return Promise.resolve()
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoDir, env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = Buffer.alloc(0)
    let stderr = ''
    let failure = null
    child.stdout.on('data', chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      for (;;) {
        const eol = buffer.indexOf(10)
        if (eol < 0) return
        const header = buffer.subarray(0, eol).toString('utf8').split(' ')
        if (header[1] === 'missing') { buffer = buffer.subarray(eol + 1); continue }
        const size = Number(header[2])
        if (buffer.length < eol + 1 + size + 1) return
        try { onBlob(header[0], buffer.subarray(eol + 1, eol + 1 + size)) } catch (error) { failure = failure || error }
        buffer = buffer.subarray(eol + 1 + size + 1)
      }
    })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`git cat-file --batch in ${repoDir} exited ${code}: ${stderr.trim()}`))
      else resolvePromise()
    })
    child.stdin.end(`${ids.join('\n')}\n`)
  })
}

async function estimateProject(name, repoDir, seenBlocks) {
  const commits = Number((await git(repoDir, ['rev-list', '--count', '--first-parent', 'HEAD'])).trim())
  // Every document blob in the history, by id.
  const objects = (await git(repoDir, ['rev-list', '--objects', '--first-parent', 'HEAD'])).split('\n')
  const blobPaths = new Map()
  for (const line of objects) {
    const space = line.indexOf(' ')
    if (space < 0) continue
    const id = line.slice(0, space)
    const path = line.slice(space + 1)
    if (!isDocumentSearchPath(path)) continue
    if (!blobPaths.has(id)) blobPaths.set(id, new Set())
    blobPaths.get(id).add(path)
  }
  // A presence span opens each time a commit adds or changes a document file.
  const spans = (await git(repoDir, ['log', '--first-parent', '--format=', '--name-only', '--diff-filter=AMT', '--no-renames', 'HEAD']))
    .split('\n').filter(path => path && isDocumentSearchPath(path)).length
  const ids = [...blobPaths.keys()]
  const result = {
    project: name,
    commits,
    documentBlobs: 0,
    documentBlobBytes: 0,
    skippedBlobs: 0,
    blocks: 0,
    newDistinctBlocks: 0,
    newDistinctBlockBytes: 0,
    presenceSpans: spans,
  }
  // Size before read, as the feeder does: over-threshold blobs are counted
  // skipped from the probe alone, never read in full.
  const sizes = await eachBlobSize(repoDir, ids)
  const readable = []
  for (const id of ids) {
    if ((sizes.get(id) ?? 0) > MAX_DOCUMENT_SEARCH_FILE_BYTES) result.skippedBlobs++
    else readable.push(id)
  }
  await eachBlob(repoDir, readable, (id, bytes) => {
    if (bytes.includes(0)) { result.skippedBlobs++; return }
    result.documentBlobs++
    result.documentBlobBytes += bytes.length
    for (const block of documentBlocks(bytes.toString('utf8'))) {
      result.blocks++
      const key = createHash('sha1').update(block.text).digest('hex')
      if (seenBlocks.has(key)) continue
      seenBlocks.add(key)
      result.newDistinctBlocks++
      result.newDistinctBlockBytes += Buffer.byteLength(block.text)
    }
  })
  return result
}

function estimateBytes({ commits, documentBlobs, skippedBlobs, blocks, distinctBlocks, distinctBlockBytes, presenceSpans }) {
  const docBlocks = distinctBlockBytes + distinctBlocks * ROW_BYTES.docBlock
  const fts = distinctBlockBytes * FTS_FACTOR
  const other = blocks * ROW_BYTES.blobBlock + presenceSpans * ROW_BYTES.presence
    + (documentBlobs + skippedBlobs) * ROW_BYTES.blob + commits * ROW_BYTES.version
  return { docBlocksBytes: docBlocks, ftsBytes: fts, otherTablesBytes: other, totalBytes: docBlocks + fts + other }
}

const mb = bytes => `${(bytes / 1e6).toFixed(1)} MB`

export async function estimate({ projectsDir, projects = [] }) {
  if (!existsSync(projectsDir)) throw new Error(`projects directory ${projectsDir} does not exist; pass --projects-dir <the server's PROJECTS_DIR>`)
  const names = (projects.length ? projects : readdirSync(projectsDir).filter(name => !name.startsWith('.')).sort())
    .filter(name => existsSync(join(projectsDir, name, 'shadow-repo', '.git')))
  const seenBlocks = new Set()
  const rows = []
  const failures = []
  for (const name of names) {
    try {
      const row = await estimateProject(name, join(projectsDir, name, 'shadow-repo'), seenBlocks)
      rows.push({ ...row, estimate: estimateBytes({ ...row, distinctBlocks: row.newDistinctBlocks, distinctBlockBytes: row.newDistinctBlockBytes }) })
    } catch (error) {
      failures.push({ project: name, error: error.message })
    }
  }
  const sum = key => rows.reduce((n, row) => n + row[key], 0)
  const totals = {
    projects: rows.length,
    commits: sum('commits'),
    documentBlobs: sum('documentBlobs'),
    documentBlobBytes: sum('documentBlobBytes'),
    skippedBlobs: sum('skippedBlobs'),
    blocks: sum('blocks'),
    distinctBlocks: seenBlocks.size,
    distinctBlockBytes: sum('newDistinctBlockBytes'),
    presenceSpans: sum('presenceSpans'),
  }
  totals.estimate = estimateBytes(totals)
  return { projectsDir, observedAt: new Date().toISOString(), rowBytes: ROW_BYTES, ftsFactor: FTS_FACTOR, projects: rows, totals, failures }
}

function printReport(report) {
  const lines = []
  lines.push(`Search Part 4 index estimate for ${report.projectsDir}, read at ${report.observedAt} (read-only; nothing written).`)
  lines.push('project\tcommits\tdoc blobs\tblob bytes\tblocks\tnew distinct blocks\tnew distinct text\tspans\test. size')
  for (const row of report.projects) {
    lines.push([row.project, row.commits, row.documentBlobs, mb(row.documentBlobBytes), row.blocks,
      row.newDistinctBlocks, mb(row.newDistinctBlockBytes), row.presenceSpans, mb(row.estimate.totalBytes)].join('\t'))
  }
  const t = report.totals
  lines.push('')
  lines.push(`TOTAL: ${t.projects} projects, ${t.commits} versions, ${t.documentBlobs} distinct document blobs (${mb(t.documentBlobBytes)}), `
    + `${t.skippedBlobs} skipped (binary or over ${MAX_DOCUMENT_SEARCH_FILE_BYTES} bytes), ${t.blocks} blob paragraphs, `
    + `${t.distinctBlocks} distinct paragraphs (${mb(t.distinctBlockBytes)}), ${t.presenceSpans} presence spans.`)
  lines.push(`ESTIMATE: doc_blocks ${mb(t.estimate.docBlocksBytes)} + doc_blocks_fts ${mb(t.estimate.ftsBytes)} (trigram ×${report.ftsFactor}) `
    + `+ other tables ${mb(t.estimate.otherTablesBytes)} = ${mb(t.estimate.totalBytes)}.`)
  for (const failure of report.failures) lines.push(`FAILED ${failure.project}: ${failure.error}`)
  return lines.join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.help) {
      console.log('usage: node bin/search-part4-estimate.mjs [--projects-dir <dir>] [--json] [--project <name>]...')
    } else {
      const report = await estimate(args)
      console.log(args.json ? JSON.stringify(report, null, 2) : printReport(report))
      if (report.failures.length) process.exitCode = 1
    }
  } catch (error) {
    console.error(`search-part4-estimate: ${error.message}`)
    process.exitCode = 2
  }
}

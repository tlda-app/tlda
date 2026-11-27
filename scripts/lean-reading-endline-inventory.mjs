#!/usr/bin/env node
// Read-only inventory for the Lean reading end-line rollout: which served
// reading maps cite a range past the end of their companion file. A map built
// by a parser that counted the empty piece after a final newline names one
// line more than the file has; this lists every such citation, and nothing
// else, so a rebuild can be planned. It writes nothing and builds nothing.
//
//   TLDA_TOKEN=... node scripts/lean-reading-endline-inventory.mjs --server URL [--project NAME ...] [--json]
//
// Reads, as the caller, through existing access-checked routes only:
//   GET /api/projects                                   the readable projects
//   GET /docs/<p>/<texBase>-source-map.json             the built reading map (a file; never a render)
//   GET /api/projects/<p>/history/shadow/source?version=<map revision>&file=<companion>
//                                                       the companion as the map's revision holds it
// Prints metadata only: project, target, page, label, companion path, the
// map's lines, the companion's physical line count, and whether the range
// ends past the file. No source text is printed or kept.
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const COMMIT = /^[0-9a-f]{40}$/

/** Lines as a reader counts them: a final newline ends the last line. */
export function physicalLines(text) {
  if (!text) return 0
  const pieces = text.split('\n')
  return text.endsWith('\n') ? pieces.length - 1 : pieces.length
}

export async function endLineInventory({ serverUrl, headers = {}, fetchImpl = fetch, projects = null }) {
  const server = serverUrl.replace(/\/$/, '')
  const get = async path => {
    const response = await fetchImpl(`${server}${path}`, { headers, redirect: 'error', cache: 'no-store' })
    return { status: response.status, body: response.ok ? Buffer.from(await response.arrayBuffer()) : null }
  }
  const listed = await get('/api/projects')
  if (!listed.body) throw new Error(`GET /api/projects answered HTTP ${listed.status}`)
  const all = JSON.parse(listed.body.toString('utf8')).projects || []
  const chosen = projects ? all.filter(project => projects.includes(project.name)) : all
  const rows = []
  const notes = []
  for (const project of chosen) {
    const targets = (project.targets || []).map(target => target?.texBase).filter(Boolean)
    if (!targets.length) continue
    for (const target of targets) {
      const map = await get(`/docs/${encodeURIComponent(project.name)}/${encodeURIComponent(target)}-source-map.json`)
      if (!map.body) { notes.push({ project: project.name, target, note: `no reading map (HTTP ${map.status})` }); continue }
      const index = JSON.parse(map.body.toString('utf8')).leanReading
      if (!index) continue
      if (!COMMIT.test(index.revision || '')) { notes.push({ project: project.name, target, note: 'reading map names no revision' }); continue }
      const companions = new Map()
      for (const [page, entries] of Object.entries(index.pages || {})) {
        for (const entry of entries || []) {
          if (!companions.has(entry.path)) {
            const query = new URLSearchParams({ version: index.revision, file: entry.path })
            const source = await get(`/api/projects/${encodeURIComponent(project.name)}/history/shadow/source?${query}`)
            if (!source.body) companions.set(entry.path, { error: `companion unreadable at ${index.revision} (HTTP ${source.status})` })
            else {
              const content = String(JSON.parse(source.body.toString('utf8')).content ?? '')
              companions.set(entry.path, { lines: physicalLines(content), sha256: createHash('sha256').update(content).digest('hex') })
            }
          }
          const companion = companions.get(entry.path)
          // A row with an error has no verdict: its line count is not of the bytes the map cites.
          const error = companion.error
            || (entry.sha256 && companion.sha256 !== entry.sha256 ? 'companion bytes differ from the bytes the map cites' : null)
          rows.push({
            project: project.name, target, page: Number(page), label: entry.label, path: entry.path,
            startLine: entry.startLine, endLine: entry.endLine, physicalLines: companion.lines ?? null,
            affected: error ? null : entry.endLine > companion.lines,
            ...(error ? { error } : {}),
          })
        }
      }
    }
  }
  return { rows, notes }
}

async function main() {
  const { values } = parseArgs({ options: { server: { type: 'string' }, project: { type: 'string', multiple: true }, json: { type: 'boolean' } } })
  if (!values.server) { process.stderr.write('usage: lean-reading-endline-inventory.mjs --server URL [--project NAME ...] [--json]\n'); process.exit(2) }
  const headers = process.env.TLDA_TOKEN ? { authorization: `Bearer ${process.env.TLDA_TOKEN}` } : {}
  const { rows, notes } = await endLineInventory({ serverUrl: values.server, headers, projects: values.project || null })
  if (values.json) { process.stdout.write(`${JSON.stringify({ rows, notes }, null, 2)}\n`); return }
  process.stdout.write(['project', 'target', 'page', 'label', 'path', 'start', 'end', 'physical', 'affected', 'error'].join('\t') + '\n')
  for (const row of rows) {
    process.stdout.write([row.project, row.target, row.page, row.label, row.path, row.startLine, row.endLine, row.physicalLines ?? '', row.affected ?? '', row.error ?? ''].join('\t') + '\n')
  }
  for (const note of notes) process.stderr.write(`${note.project}\t${note.target}\t${note.note}\n`)
  const affected = rows.filter(row => row.affected)
  process.stderr.write(`${rows.length} citations, ${affected.length} affected in ${new Set(affected.map(row => row.project)).size} projects\n`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(`${error.message}\n`); process.exit(1) })

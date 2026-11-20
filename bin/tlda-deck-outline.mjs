#!/usr/bin/env node
/**
 * Materialized Deck Outline CLI (`tlda deck-outline checkout` / `apply`).
 *
 * Materializes a version-pinned editable Markdown outline (`shared/deck-outline.mjs`)
 * into `<bound-worktree-or-cwd>/.tlda/outline/<project>-d<depth>.outline.md` so
 * agents can edit slide structure and bullets with ordinary file/patch tools while
 * preserving untouched R/Python/OJS chunks, `.notes`, `.library`, `.locked` guards,
 * and `expectedRevision` (`stale-base`) concurrency checks on commit.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CONFIG_DIR,
  getActiveEnvName,
  getReadToken,
  getRwToken,
  getServerUrl,
} from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import {
  commitDeckOutlineSource,
  deckOutlineExternalRefs,
  formatEditableDeckOutline,
  parseDeckOutline,
  previewDeckOutlineEdits,
} from '../shared/deck-outline.mjs'
import { bookSourceBindings } from '../cli/lib/book-path.mjs'
import { moveInOutline, parseMoveOperands } from '../cli/lib/deck-outline-move.mjs'
import { checkDeckSlidePreservation } from '../shared/deck-slide-preservation.mjs'

const __filename = fileURLToPath(import.meta.url)

const HEADER_RE = /^\uFEFF?[ \t]*<!--\s*tlda-outline:\s*(\{[^\r\n]*?\})\s*-->[ \t]*(?:\r?\n)?/

export const DECK_OUTLINE_USAGE = `Usage:
  tlda deck-outline checkout <project> [--depth <1..5>] [--file <rel.qmd>] [--out <path>] [--server <url>]
  tlda deck-outline apply <outline-file> [--dry-run] [--allow-locked] [--delete-removed] [--approval-id <Skip-message-id>] [--by <agent>] [--server <url>]
  tlda deck-outline move <project> <what>... after|before|onto <where> [--dry-run] [--file <rel.qmd>] [--by <agent>] [--server <url>]

Commands:
  checkout   Fetch a deck's live QMD source + sourceRevision and write an editable
             materialized outline (.outline.md) pinned to that baseRevision.
  apply      Validate baseRevision, reconstruct the QMD preserving untouched code chunks
             and speaker notes, commit via source-room, and refresh the outline file.
  move       Move sections, slides or beats by naming them, through checkout + apply.
             <what> and <where> are selectors, each one shell argument: #id or a
             slide title (or a unique start of it), then > and a kind (figure,
             display, table, frame, centered, bullet) with :first, :last or
             :nth(k). Quote arguments with spaces or >. Examples:
               move conditioning-nov12 "Two Calls" after "What Ordinary Sampling"
               move conditioning-nov12 "The Caveat > figure" onto "Two Stages"
               move conditioning-nov12 "Old Slide" onto library
             A slide goes after/before a slide or onto a section; a beat goes
             after/before a beat or onto a slide (at its end; a figure on top).

Checkout options:
  --depth <1..5>     Outline depth (default: 3)
                       1 = # sections
                       2 = + ## slide titles
                       3 = + top-level bullets, figures, tables, frames
                       4 = + nested sub-bullets
                       5 = + full callouts / fenced blocks / raw pipe tables
  --file <rel.qmd>   Deck source path in project (default: project's main .qmd root)
  --out <path>       Output path (default: <bound-sourceDir-or-cwd>/.tlda/outline/<project>-d<depth>.outline.md)
  --server <url>     Override tlda store server URL

Apply options:
  --dry-run          Preview structural & text edits and check locks/stale-base without committing
  --allow-locked     Permit edits to .locked sections or slides
  --delete-removed   Delete slides omitted from the outline instead of keeping them as {.library}
  --approval-id <id> Cite Skip's explicit cut/unplace instruction; verified on submission
  --by <agent>       Author attribution for source-room commit
  --server <url>     Override server URL recorded in the outline header`

function trimServerUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

export function parseDeckOutlineArgs(argv = []) {
  const args = [...argv]
  let help = false
  const filtered = []
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') help = true
    else filtered.push(arg)
  }

  const subcommand = filtered[0] || null
  if (help) return { help: true, subcommand }
  if (!subcommand) {
    throw new Error('Missing subcommand (expected `checkout` or `apply`).')
  }
  if (subcommand !== 'checkout' && subcommand !== 'apply' && subcommand !== 'move') {
    throw new Error(`Unknown deck-outline subcommand: ${JSON.stringify(subcommand)} (expected \`checkout\`, \`apply\` or \`move\`).`)
  }

  if (subcommand === 'move') {
    const opts = { subcommand: 'move', project: null, operands: [], dryRun: false, file: null, by: null, server: null, token: null }
    const positionals = []
    for (let i = 1; i < filtered.length; i++) {
      const a = filtered[i]
      if (a === '--dry-run') opts.dryRun = true
      else if (a === '--approval-id') {
        const val = filtered[++i]
        if (!/^[1-9]\d*$/.test(val || '')) throw new Error('`--approval-id` requires a positive Skip message ID.')
        opts.approvalId = Number(val)
      } else if (a === '--file' || a === '--by' || a === '--server' || a === '--token') {
        const val = filtered[++i]
        if (!val || val.startsWith('--')) throw new Error(`\`${a}\` requires a value.`)
        opts[a.slice(2)] = a === '--server' ? trimServerUrl(val) : val
      } else if (a.startsWith('--')) {
        throw new Error(`Unknown flag for \`deck-outline move\`: ${a}`)
      } else positionals.push(a)
    }
    if (positionals.length < 4) {
      throw new Error('`tlda deck-outline move` requires <project> <what>... after|before|onto <where>.')
    }
    opts.project = positionals[0]
    opts.operands = positionals.slice(1)
    return opts
  }

  if (subcommand === 'checkout') {
    const opts = {
      subcommand: 'checkout',
      project: null,
      depth: 3,
      file: null,
      out: null,
      server: null,
      token: null,
    }
    const positionals = []
    for (let i = 1; i < filtered.length; i++) {
      const a = filtered[i]
      if (a === '--depth') {
        const val = filtered[++i]
        if (val == null) throw new Error('`--depth` requires an integer from 1 to 5.')
        const num = Number(val)
        if (!Number.isInteger(num) || num < 1 || num > 5) {
          throw new Error(`Invalid --depth ${JSON.stringify(val)}: expected an integer from 1 to 5.`)
        }
        opts.depth = num
      } else if (a === '--file') {
        const val = filtered[++i]
        if (!val || val.startsWith('--')) throw new Error('`--file` requires a relative .qmd path.')
        opts.file = val
      } else if (a === '--out') {
        const val = filtered[++i]
        if (!val || val.startsWith('--')) throw new Error('`--out` requires a file path.')
        opts.out = val
      } else if (a === '--server') {
        const val = filtered[++i]
        if (!val || val.startsWith('--')) throw new Error('`--server` requires a URL.')
        opts.server = trimServerUrl(val)
      } else if (a === '--token') {
        const val = filtered[++i]
        if (!val || val.startsWith('--')) throw new Error('`--token` requires a token value.')
        opts.token = val
      } else if (a.startsWith('-')) {
        throw new Error(`Unknown flag for \`deck-outline checkout\`: ${a}`)
      } else {
        positionals.push(a)
      }
    }
    if (positionals.length !== 1) {
      throw new Error('`tlda deck-outline checkout` requires exactly one <project> argument.')
    }
    opts.project = positionals[0]
    return opts
  }

  const opts = {
    subcommand: 'apply',
    outlineFile: null,
    dryRun: false,
    allowLocked: false,
    deleteRemoved: false,
    by: null,
    server: null,
    token: null,
  }
  const positionals = []
  for (let i = 1; i < filtered.length; i++) {
    const a = filtered[i]
    if (a === '--dry-run') {
      opts.dryRun = true
    } else if (a === '--allow-locked') {
      opts.allowLocked = true
    } else if (a === '--delete-removed') {
      opts.deleteRemoved = true
    } else if (a === '--approval-id') {
      const val = filtered[++i]
      if (!/^[1-9]\d*$/.test(val || '')) throw new Error('`--approval-id` requires a positive Skip message ID.')
      opts.approvalId = Number(val)
    } else if (a === '--by') {
      const val = filtered[++i]
      if (!val || val.startsWith('--')) throw new Error('`--by` requires an author/agent name.')
      opts.by = val
    } else if (a === '--server') {
      const val = filtered[++i]
      if (!val || val.startsWith('--')) throw new Error('`--server` requires a URL.')
      opts.server = trimServerUrl(val)
    } else if (a === '--token') {
      const val = filtered[++i]
      if (!val || val.startsWith('--')) throw new Error('`--token` requires a token value.')
      opts.token = val
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag for \`deck-outline apply\`: ${a}`)
    } else {
      positionals.push(a)
    }
  }
  if (positionals.length !== 1) {
    throw new Error('`tlda deck-outline apply` requires exactly one <outline-file> argument.')
  }
  opts.outlineFile = positionals[0]
  return opts
}

function resolveEnvSuffix(explicitEnvName = null) {
  if (explicitEnvName) return daemonStateSuffix(explicitEnvName)
  if (process.env.TLDA_ENV) return daemonStateSuffix(process.env.TLDA_ENV)
  try {
    return daemonStateSuffix(getActiveEnvName())
  } catch {
    return ''
  }
}

/**
 * Default `--out` path inside the project's bound local checkout (if present on
 * this machine) or `cwd`, under `.tlda/outline/<project>-d<depth>.outline.md`.
 * Avoids `/tmp` and `.git/` so sandboxed harnesses (`workspace-write`) can patch
 * the materialized outline directly without EROFS/EPERM, while keeping it out of
 * tracked source sync.
 */
export function resolveDefaultOutlineOutPath({
  project,
  depth = 3,
  configDir = CONFIG_DIR,
  envName = null,
  cwd = process.cwd(),
}) {
  let baseDir = cwd
  try {
    const suffix = resolveEnvSuffix(envName)
    const rows = bookSourceBindings(configDir, suffix)
    const match = rows.find(row => {
      if (row.name !== project) return false
      try {
        return fs.statSync(row.sourceDir).isDirectory()
      } catch {
        return false
      }
    })
    if (match) baseDir = match.sourceDir
  } catch {
    // Unbound or missing source-bindings file falls back to cwd.
  }
  const safeName = String(project).replace(/[^a-zA-Z0-9._-]+/g, '-')
  return path.join(baseDir, '.tlda', 'outline', `${safeName}-d${depth}.outline.md`)
}

function ensureOutlineFileParent(outPath) {
  const dir = path.dirname(outPath)
  fs.mkdirSync(dir, { recursive: true })
  const normalized = dir.split(path.sep)
  const len = normalized.length
  if (len >= 2 && normalized[len - 2] === '.tlda' && normalized[len - 1] === 'outline') {
    const gitignorePath = path.join(dir, '.gitignore')
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, '*\n', 'utf8')
    }
  }
}

// How to edit the file, written under its header so an agent need not read
// this tool's source; `parseMaterializedDeckOutline` strips it back off.
export const OUTLINE_EDIT_HELP = `<!-- How to edit, then: tlda deck-outline apply <this file> --dry-run, and again without --dry-run
- # is a section, ## a slide. Bullets under a slide are its beats; indented bullets are sub-beats.
- {#id} at the end of a line ties it to the deck. Move a line, keeping its id, to move that thing.
- Edit a heading or a bullet's text to change it. [figure], [table], [frame], [display] and
  [centered] beats come from their blocks: move them here, edit them in the deck.
- A line without an id is added as new. A slide or section left out is kept as {.library}
  (--delete-removed deletes it); a beat left out is deleted.
- Add or remove .library or .locked in a heading's {...}. Locked sections and slides refuse
  changes unless apply gets --allow-locked.
- Apply refuses if the deck changed since this checkout; check out again.
-->`

export function serializeMaterializedDeckOutline({ meta, outlineMarkdown }) {
  const headerObj = {
    project: meta.project,
    file: meta.file,
    depth: meta.depth,
    baseRevision: meta.baseRevision,
    server: meta.server,
  }
  const body = String(outlineMarkdown || '').replace(/\r\n/g, '\n').replace(/\n+$/, '')
  return `<!-- tlda-outline: ${JSON.stringify(headerObj)} -->\n${OUTLINE_EDIT_HELP}\n\n${body}\n`
}

export function parseMaterializedDeckOutline(rawContent) {
  const text = String(rawContent ?? '')
  const match = text.match(HEADER_RE)
  if (!match) {
    throw new Error(
      'Missing `<!-- tlda-outline: {...} -->` metadata header on line 1. Check out the outline first with `tlda deck-outline checkout <project>`.',
    )
  }
  let meta
  try {
    meta = JSON.parse(match[1])
  } catch (err) {
    throw new Error(`Malformed \`tlda-outline\` JSON header on line 1: ${err.message}`)
  }
  if (!meta || typeof meta !== 'object') {
    throw new Error('Malformed `tlda-outline` metadata header: expected a JSON object.')
  }
  if (typeof meta.project !== 'string' || !meta.project.trim()) {
    throw new Error('`tlda-outline` header is missing `project`.')
  }
  if (typeof meta.file !== 'string' || !meta.file.trim()) {
    throw new Error('`tlda-outline` header is missing `file`.')
  }
  if (typeof meta.baseRevision !== 'string' || !/^[0-9a-f]{40}$/i.test(meta.baseRevision.trim())) {
    throw new Error(
      `\`tlda-outline\` header has missing or non-40-hex \`baseRevision\` (${JSON.stringify(meta.baseRevision ?? null)}).`,
    )
  }
  const depth = Number.isInteger(meta.depth) && meta.depth >= 1 && meta.depth <= 5 ? meta.depth : 3
  const afterHeader = text.slice(match[0].length)
    .replace(/^[ \t]*<!-- How to edit[\s\S]*?-->[ \t]*(?:\r?\n)?/, '')
    .replace(/^(?:[ \t]*\r?\n)?/, '')
  return {
    meta: {
      project: meta.project.trim(),
      file: meta.file.trim(),
      depth,
      baseRevision: meta.baseRevision.trim(),
      server: meta.server ? trimServerUrl(meta.server) : null,
    },
    outlineMarkdown: afterHeader,
  }
}

function makeAuthedFetch(fetchImpl, token) {
  return async (url, init = {}) => {
    const headers = new Headers(init.headers || {})
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    return fetchImpl(url, { ...init, headers })
  }
}

function resolveDefaultToken(explicitToken = null) {
  if (explicitToken) return explicitToken
  try {
    return getRwToken() || getReadToken() || null
  } catch {
    return process.env.TLDA_TOKEN || null
  }
}

async function readJsonResponse(res, contextLabel) {
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = null
  }
  if (!res.ok) {
    const detail = data?.error || text || `HTTP ${res.status}`
    throw new Error(`${contextLabel} failed (${res.status}): ${detail}`)
  }
  return data
}

async function discoverDeckMainFile({ server, project, authedFetch }) {
  const projectUrl = `${server}/api/projects/${encodeURIComponent(project)}`
  const projRes = await authedFetch(projectUrl)
  const projData = await readJsonResponse(projRes, `GET ${projectUrl}`)

  if (typeof projData?.mainFile === 'string' && /\.qmd$/i.test(projData.mainFile)) {
    return projData.mainFile
  }
  if (Array.isArray(projData?.documentRoots)) {
    for (const root of projData.documentRoots) {
      const rootPath = typeof root === 'string' ? root : root?.path
      if (typeof rootPath === 'string' && /\.qmd$/i.test(rootPath)) return rootPath
    }
  }

  const filesUrl = `${server}/api/projects/${encodeURIComponent(project)}/files`
  const filesRes = await authedFetch(filesUrl)
  if (filesRes.ok) {
    const filesData = await filesRes.json().catch(() => null)
    const docMatch = filesData?.documents?.find(d => typeof d?.sourceFile === 'string' && /\.qmd$/i.test(d.sourceFile))
    if (docMatch) return docMatch.sourceFile
    const fileMatch = filesData?.files?.find(f => {
      const p = typeof f === 'string' ? f : f?.path
      return typeof p === 'string' && /\.qmd$/i.test(p)
    })
    if (fileMatch) return typeof fileMatch === 'string' ? fileMatch : fileMatch.path
  }

  throw new Error(
    `Project ${JSON.stringify(project)} at ${server} has no declared .qmd deck file (mainFile=${JSON.stringify(projData?.mainFile ?? null)}); pass --file <rel.qmd>.`,
  )
}

async function fetchDeckSourceAt({ server, project, file, revision = null, authedFetch }) {
  if (revision && String(revision).startsWith('build-')) {
    const hash = String(revision).slice('build-'.length)
    const shadowUrl = `${server}/api/projects/${encodeURIComponent(project)}/history/shadow/source?version=${encodeURIComponent(hash)}&file=${encodeURIComponent(file)}`
    const res = await authedFetch(shadowUrl)
    const data = await readJsonResponse(res, `GET ${shadowUrl}`)
    if (typeof data?.content !== 'string') {
      throw new Error(`Shadow source response for ${project}/${file} @ ${revision} did not contain string content.`)
    }
    return { source: data.content, revision: String(revision) }
  }

  const query = revision ? `?revision=${encodeURIComponent(revision)}` : ''
  const sourceUrl = `${server}/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(file)}${query}`
  const res = await authedFetch(sourceUrl)
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    let detail = body
    try {
      detail = JSON.parse(body)?.error || body
    } catch {
      // plain text error body
    }
    throw new Error(`GET ${sourceUrl} failed (${res.status}): ${detail || `HTTP ${res.status}`}`)
  }
  const source = await res.text()
  let resolvedRev = res.headers.get('x-tlda-source-revision') || revision || null

  if (!resolvedRev) {
    const headUrl = `${server}/api/projects/${encodeURIComponent(project)}/source-head`
    const headRes = await authedFetch(headUrl)
    if (headRes.ok) {
      const headData = await headRes.json().catch(() => null)
      if (typeof headData?.revision === 'string' && headData.revision.trim()) {
        resolvedRev = headData.revision.trim()
      }
    }
  }

  return { source, revision: resolvedRev }
}

function countSummaryField(value) {
  if (Array.isArray(value)) return value.length
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function formatSummaryLine(summary) {
  if (!summary) return 'no summary'
  if (summary.unchanged) return 'unchanged (0 edits)'
  const parts = []
  const added = countSummaryField(summary.added)
  const imported = countSummaryField(summary.imported)
  const removed = countSummaryField(summary.removed)
  const moved = countSummaryField(summary.moved)
  const reordered = countSummaryField(summary.reordered)
  const renamed = countSummaryField(summary.renamed)
  const textEdits = countSummaryField(summary.textEdits)
  const libraryChanged = countSummaryField(summary.libraryChanged)
  const lockChanged = countSummaryField(summary.lockChanged)
  const empty = countSummaryField(summary.empty)
  if (added) parts.push(`+${added} added`)
  if (imported) parts.push(`+${imported} imported`)
  if (removed) parts.push(`-${removed} removed`)
  if (moved) parts.push(`${moved} moved`)
  if (reordered) parts.push(`${reordered} reordered`)
  if (renamed) parts.push(`${renamed} renamed`)
  if (textEdits) parts.push(`${textEdits} text edit(s)`)
  if (libraryChanged) parts.push(`${libraryChanged} library toggle(s)`)
  if (lockChanged) parts.push(`${lockChanged} lock toggle(s)`)
  if (empty) parts.push(`${empty} empty slide(s)`)
  return parts.length ? parts.join(', ') : 'modified'
}

export async function checkoutDeckOutline(options, runtime = {}) {
  const {
    fetchImpl = globalThis.fetch,
    configDir = CONFIG_DIR,
    envName = null,
    cwd = process.cwd(),
  } = runtime

  const server = trimServerUrl(options.server || getServerUrl(envName))
  const token = resolveDefaultToken(options.token)
  const authedFetch = makeAuthedFetch(fetchImpl, token)
  const depth = options.depth ?? 3
  const project = options.project

  const file = options.file || await discoverDeckMainFile({ server, project, authedFetch })
  const { source, revision: baseRevision } = await fetchDeckSourceAt({
    server,
    project,
    file,
    authedFetch,
  })
  if (!baseRevision || !/^[0-9a-f]{40}$/i.test(baseRevision)) {
    throw new Error(
      `Server ${server} did not return a 40-char sourceRevision for ${project}/${file} (got ${JSON.stringify(baseRevision)}). Cannot pin outline safely.`,
    )
  }

  const outlineMarkdown = formatEditableDeckOutline(source, { depth })
  const parsed = parseDeckOutline(source, [], { sourceFile: file })
  const outPath = path.resolve(
    cwd,
    options.out || resolveDefaultOutlineOutPath({ project, depth, configDir, envName, cwd }),
  )

  ensureOutlineFileParent(outPath)
  const serialized = serializeMaterializedDeckOutline({
    meta: { project, file, depth, baseRevision, server },
    outlineMarkdown,
  })
  fs.writeFileSync(outPath, serialized, 'utf8')

  return {
    ok: true,
    project,
    file,
    depth,
    baseRevision,
    server,
    outPath,
    stats: parsed.stats,
  }
}

export async function applyDeckOutline(options, runtime = {}) {
  const {
    fetchImpl = globalThis.fetch,
    envName = null,
    cwd = process.cwd(),
    acceptTimeoutMs = 30_000,
    acceptPollIntervalMs = 200,
  } = runtime

  const outlinePath = path.resolve(cwd, options.outlineFile)
  if (!fs.existsSync(outlinePath)) {
    throw new Error(`Outline file not found: ${outlinePath}`)
  }
  const rawOutline = fs.readFileSync(outlinePath, 'utf8')
  const { meta, outlineMarkdown } = parseMaterializedDeckOutline(rawOutline)

  const server = trimServerUrl(options.server || meta.server || getServerUrl(envName))
  const token = resolveDefaultToken(options.token)
  const authedFetch = makeAuthedFetch(fetchImpl, token)
  const { project, file, depth, baseRevision } = meta

  // 1. Check current live revision before reconstructing/submitting so stale bases fail fast and cleanly.
  const live = await fetchDeckSourceAt({ server, project, file, authedFetch })
  if (live.revision && live.revision !== baseRevision) {
    const err = new Error(
      `stale-base: outline ${outlinePath} was checked out from ${baseRevision}, but ${project}/${file} on ${server} is now at ${live.revision}. Nothing was written.`,
    )
    err.stale = true
    err.expectedRevision = baseRevision
    err.currentRevision = live.revision
    throw err
  }

  // 2. Resolve any external `from=<project>` slide/section references.
  const extRefs = deckOutlineExternalRefs(outlineMarkdown)
  const externalSources = {}
  const mainFileCache = new Map([[project, file]])
  for (const ref of extRefs) {
    const targetProject = ref.project || project
    let targetFile = mainFileCache.get(targetProject)
    if (!targetFile) {
      targetFile = await discoverDeckMainFile({ server, project: targetProject, authedFetch })
      mainFileCache.set(targetProject, targetFile)
    }
    const fetched = await fetchDeckSourceAt({
      server,
      project: targetProject,
      file: targetFile,
      revision: ref.revision || null,
      authedFetch,
    })
    externalSources[ref.key] = fetched.source
  }

  // 3. Reconstruct & validate via shared/deck-outline.mjs.
  const preview = previewDeckOutlineEdits({
    baseSource: live.source,
    editedOutlineMarkdown: outlineMarkdown,
    depth,
    externalSources,
    keepRemovedAsLibrary: !options.deleteRemoved,
    allowLockedEdit: Boolean(options.allowLocked),
  })

  if (!preview.ok) {
    const reasons = [
      ...preview.errors,
      ...(options.allowLocked
        ? []
        : preview.lockViolations.map(v => `Locked ${v.kind} "${v.title}" (#${v.id}): ${v.reason}.`)),
    ]
    const err = new Error(`Outline validation failed for ${project}/${file}:\n- ${reasons.join('\n- ')}`)
    err.preview = preview
    throw err
  }

  const agentCaller = process.env.FLEET_ID || process.env.TLDA_AGENT_NAME || (options.by && !['skip', 'fleet:skip'].includes(options.by))
  if (agentCaller) {
    const preservation = checkDeckSlidePreservation(live.source, preview.nextSource, { approved: Boolean(options.approvalId) })
    if (!preservation.allow) throw new Error(preservation.reason)
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      project,
      file,
      depth,
      baseRevision,
      revision: baseRevision,
      outlinePath,
      summary: preview.summary,
      warnings: preview.warnings,
      lockOverridden: preview.lockOverridden,
    }
  }

  if (preview.summary.unchanged) {
    return {
      ok: true,
      dryRun: false,
      unchanged: true,
      project,
      file,
      depth,
      baseRevision,
      revision: baseRevision,
      outlinePath,
      summary: preview.summary,
      warnings: preview.warnings,
      lockOverridden: preview.lockOverridden,
    }
  }

  // 4. Commit through revision-checked POST /api/projects/:name/source-room/files.
  const editedBy = process.env.FLEET_ID || options.by || process.env.TLDA_AGENT_NAME || process.env.USER || 'tlda-deck-outline'
  const commitUrl = `${server}/api/projects/${encodeURIComponent(project)}/source-room/files`
  const commitResult = await commitDeckOutlineSource({
    fetchImpl: authedFetch,
    url: commitUrl,
    file,
    expectedRevision: baseRevision,
    nextSource: preview.nextSource,
    editedBy,
    approvalId: options.approvalId,
  })

  if (commitResult.stale) {
    const err = new Error(
      `stale-base: commit rejected at ${commitUrl} — expected ${commitResult.expectedRevision}, server is at ${commitResult.currentRevision || 'a newer revision'}. Nothing was written.`,
    )
    err.stale = true
    err.expectedRevision = commitResult.expectedRevision
    err.currentRevision = commitResult.currentRevision
    throw err
  }

  if (!commitResult.ok) {
    throw new Error(`Commit to ${commitUrl} failed: ${commitResult.error}`)
  }

  // The source-room response names a proposal, not an accepted revision.
  // Like rehearsal filing, observe the accepted source carrying our exact
  // text before reporting success or advancing the local outline's pin.
  const started = Date.now()
  let newRevision = null
  let lastRevision = baseRevision
  while (Date.now() - started < acceptTimeoutMs) {
    const remainingMs = Math.max(1, acceptTimeoutMs - (Date.now() - started))
    let accepted
    try {
      accepted = await fetchDeckSourceAt({
        server, project, file,
        authedFetch: (url, init = {}) => authedFetch(url, {
          ...init, signal: AbortSignal.timeout(remainingMs),
        }),
      })
    } catch (error) {
      throw new Error(`Outline submitted for ${project}/${file} (proposal ${commitResult.revision || 'unknown'}), but accepted-source verification failed: ${error.message}. Outline pin remains ${baseRevision}.`)
    }
    lastRevision = accepted.revision
    if (accepted.source === preview.nextSource && /^[0-9a-f]{40}$/i.test(accepted.revision || '')) {
      newRevision = accepted.revision
      break
    }
    if (accepted.source !== live.source) {
      throw new Error(`Outline submitted for ${project}/${file} (proposal ${commitResult.revision || 'unknown'}), but accepted source changed to different text at ${lastRevision || 'unknown'}. Outline pin remains ${baseRevision}; no second write was attempted.`)
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(acceptPollIntervalMs, remainingMs)))
  }
  if (!newRevision) {
    throw new Error(`Outline submitted for ${project}/${file} (proposal ${commitResult.revision || 'unknown'}), but not confirmed in accepted source after ${Date.now() - started} ms (last accepted revision ${lastRevision || 'none'}). Outline pin remains ${baseRevision}.`)
  }

  // 5. Refresh the outline file in place with the new baseRevision and canonicalized outline.
  if (newRevision && /^[0-9a-f]{40}$/i.test(newRevision)) {
    const refreshedMarkdown = formatEditableDeckOutline(preview.nextSource, { depth })
    const refreshedContent = serializeMaterializedDeckOutline({
      meta: { project, file, depth, baseRevision: newRevision, server },
      outlineMarkdown: refreshedMarkdown,
    })
    fs.writeFileSync(outlinePath, refreshedContent, 'utf8')
  }

  return {
    ok: true,
    dryRun: false,
    unchanged: false,
    project,
    file,
    depth,
    baseRevision,
    revision: newRevision || baseRevision,
    outlinePath,
    summary: preview.summary,
    warnings: preview.warnings,
    lockOverridden: preview.lockOverridden,
  }
}

/**
 * Move named sections, slides or beats: check the outline out, move its
 * lines, and apply it. The outline file is a temporary one under the
 * checkout's default directory; apply refreshes it on success.
 */
export async function moveDeckOutline(options, runtime = {}) {
  const { whats, how, where } = parseMoveOperands(options.operands)
  const depth = [...whats, where].some(s => /#[^\s>]*:\d+:\d+/.test(s)) ? 4 : 3
  const out = resolveDefaultOutlineOutPath({
    project: options.project, depth, configDir: runtime.configDir || CONFIG_DIR, envName: runtime.envName || null, cwd: runtime.cwd || process.cwd(),
  }).replace(/\.outline\.md$/, `-move-${process.pid}.outline.md`)
  const checkedOut = await checkoutDeckOutline({ ...options, depth, out }, runtime)
  try {
    const { meta, outlineMarkdown } = parseMaterializedDeckOutline(fs.readFileSync(checkedOut.outPath, 'utf8'))
    const moved = moveInOutline(outlineMarkdown, { whats, how, where })
    fs.writeFileSync(checkedOut.outPath, serializeMaterializedDeckOutline({ meta, outlineMarkdown: moved }), 'utf8')
    const res = await applyDeckOutline({ outlineFile: checkedOut.outPath, dryRun: options.dryRun, by: options.by, approvalId: options.approvalId, server: options.server, token: options.token }, runtime)
    return { ...res, movedOutline: moved }
  } finally {
    fs.rmSync(checkedOut.outPath, { force: true })
  }
}

export async function runDeckOutlineCli(argv = process.argv.slice(2), runtime = {}) {
  const stdout = runtime.stdout || process.stdout
  const stderr = runtime.stderr || process.stderr

  let parsed
  try {
    parsed = parseDeckOutlineArgs(argv)
  } catch (err) {
    stderr.write(`Error: ${err.message}\n\n${DECK_OUTLINE_USAGE}\n`)
    return 2
  }

  if (parsed.help) {
    stdout.write(`${DECK_OUTLINE_USAGE}\n`)
    return 0
  }

  try {
    if (parsed.subcommand === 'checkout') {
      const res = await checkoutDeckOutline(parsed, runtime)
      const libNote = res.stats.librarySlideCount ? ` (+${res.stats.librarySlideCount} library)` : ''
      stdout.write(
        [
          `Checked out ${res.project}/${res.file} (depth ${res.depth})`,
          `  Outline:      ${res.outPath}`,
          `  Base rev:     ${res.baseRevision}`,
          `  Slides:       ${res.stats.slideCount} placed${libNote}, ${res.stats.sectionCount} section(s)`,
          `  Apply edits:  tlda deck-outline apply ${res.outPath}`,
        ].join('\n') + '\n',
      )
      return 0
    }

    if (parsed.subcommand === 'move') {
      const res = await moveDeckOutline(parsed, runtime)
      const order = res.movedOutline.split('\n').filter(l => /^#{1,2}\s/.test(l)).map(l => l.replace(/\s*\{[^{}]*\}\s*$/, ''))
      stdout.write(
        [
          res.dryRun ? `Dry-run OK for ${res.project}/${res.file} @ ${res.baseRevision}` : `Moved in ${res.project}/${res.file}: ${res.baseRevision} -> ${res.revision}`,
          `  Summary: ${formatSummaryLine(res.summary)}`,
          ...(res.dryRun ? ['  Order after the move:', ...order.map(l => `    ${l}`)] : []),
          ...(res.warnings.length ? res.warnings.map(w => `  Warning: ${w}`) : []),
        ].join('\n') + '\n',
      )
      return 0
    }

    const res = await applyDeckOutline(parsed, runtime)
    const summaryText = formatSummaryLine(res.summary)
    if (res.dryRun) {
      stdout.write(
        [
          `Dry-run OK for ${res.project}/${res.file} @ ${res.baseRevision}`,
          `  Summary: ${summaryText}`,
          ...(res.warnings.length ? res.warnings.map(w => `  Warning: ${w}`) : []),
        ].join('\n') + '\n',
      )
      return 0
    }

    if (res.unchanged) {
      stdout.write(
        [
          `No source changes for ${res.project}/${res.file} @ ${res.baseRevision} (${summaryText})`,
          ...(res.warnings.length ? res.warnings.map(w => `  Warning: ${w}`) : []),
        ].join('\n') + '\n',
      )
      return 0
    }

    stdout.write(
      [
        `Applied outline to ${res.project}/${res.file}`,
        `  Revision:  ${res.baseRevision} -> ${res.revision}`,
        `  Summary:   ${summaryText}`,
        `  Refreshed: ${res.outlinePath}`,
        ...(res.warnings.length ? res.warnings.map(w => `  Warning: ${w}`) : []),
      ].join('\n') + '\n',
    )
    return 0
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`)
    return 1
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
  runDeckOutlineCli().then(code => process.exit(code))
}

// The paper beside its Lean (shared/paper-lean-correspondence.mjs), written
// once per attributed build as `<primary>-paper-lean.json` in the project's
// output. The TeX is the render input the build just compiled; the Lean
// companions and their check records are read only from the accepted tree,
// as the paper's Lean readings are.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { paperLeanCorrespondence } from '../../shared/paper-lean-correspondence.mjs'
import { paperLeanAnchor } from '../../shared/paper-lean-anchor.mjs'
import { maskLeanNonCode } from '../../shared/symbolic-reading.mjs'
import { isCompanionPath } from '../../shared/tex-deps.mjs'
import { leanCheckRecordPath } from '../../shared/lean-check-record.mjs'
import { leanCodeBlockHtml } from './lean-source-page.mjs'

export const paperLeanFile = primary => `${basename(primary, '.tex')}-paper-lean.json`

function companionPaths(srcDir) {
  const root = join(srcDir, 'checks')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(srcDir, join(entry.parentPath ?? entry.path, entry.name)).split('\\').join('/'))
    .filter(isCompanionPath)
    .sort()
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/** Where each row's statement is drawn: its page and the label's vertical
 * extent there, from the target's source map. */
function clips(outDir, targets) {
  const out = new Map()
  for (const { target } of targets) {
    const map = readJson(join(outDir, `${target}-source-map.json`))
    for (const label of map?.labels || []) {
      if (Number.isSafeInteger(label.page) && Number.isFinite(label.yTop) && Number.isFinite(label.yBottom) && label.yBottom > label.yTop) {
        out.set(`${target}\u0000${label.label}`, { page: label.page, yTop: label.yTop, yBottom: label.yBottom })
      }
    }
  }
  return out
}

export async function writePaperLean({ name, srcDir, outDir, mainFiles, sourceRevision, readingInput, readAcceptedReadings, log = () => {} }) {
  const file = join(outDir, paperLeanFile(mainFiles[0]))
  const paths = companionPaths(srcDir)
  if (!paths.length || !readAcceptedReadings || !/^[a-f0-9]{40}$/.test(sourceRevision || '') || !/^[a-f0-9]{40}$/.test(readingInput || '')) {
    rmSync(file, { force: true })
    writePaperLeanSections(outDir, mainFiles[0], [])
    return null
  }
  const admitted = await readAcceptedReadings([...paths, ...paths.map(leanCheckRecordPath)])
  const companions = paths.filter(path => admitted.has(path)).map(path => ({ file: path, content: readFileSync(join(srcDir, path), 'utf8') }))
  const records = new Map(companions.map(c => c.file)
    .filter(path => admitted.has(leanCheckRecordPath(path)) && existsSync(join(srcDir, leanCheckRecordPath(path))))
    .map(path => [path, readFileSync(join(srcDir, leanCheckRecordPath(path)), 'utf8')]))
  const read = rel => {
    const full = join(srcDir, rel)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  }
  const targets = mainFiles.map((root, index) => {
    const target = basename(root, '.tex')
    return { target, root, read, body: index === 0, theoremMap: readJson(join(outDir, `${target}-theorem-map.json`)) || {} }
  })
  const { rows, reached, skipped } = paperLeanCorrespondence({ targets, companions, records })
  const where = clips(outDir, targets)
  for (const row of rows) if (!row.repeat) row.clip = where.get(row.key) || null
  const record = { project: name, revision: sourceRevision, input: readingInput, targets: targets.map(t => ({ target: t.target, root: t.root })), reached, rows }
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(record))
  renameSync(tmp, file)
  // The same record as the document read beside the paper: one section per
  // paper page that has items, each to sit level with its page.
  writePaperLeanSections(outDir, mainFiles[0], paperLeanSections(record))
  log(`Paper ⇄ Lean: ${reached} rows from the body results, ${rows.length - reached} not reached${skipped.length ? `; ${skipped.length} labelled item${skipped.length === 1 ? '' : 's'} with no environment or heading left out: ${skipped.join(', ')}` : ''}`)
  return record
}

// The sections live in one folder beside the paper's outputs, listed by an
// index the parts listing reads: `<primary>-paper-lean/<target>-p<page>.md`.
export const paperLeanSectionsDir = primary => `${basename(primary, '.tex')}-paper-lean`
export const paperLeanIndexFile = primary => `${basename(primary, '.tex')}-paper-lean-sections.json`

// A section's height on the canvas before it has rendered, in the Markdown
// column's pixels, from its text. It errs short: a rendered section grows to
// its content and the sections below move down (src/besidePaperRestack.ts),
// but one drawn too tall leaves the next section below its page.
export function estimateSectionHeight(markdown) {
  let height = 60, code = false, folded = false, inStyle = false
  for (const line of String(markdown).split('\n')) {
    if (/^<style\b/.test(line)) { inStyle = true; continue }
    if (/^<\/style>/.test(line)) { inStyle = false; continue }
    if (inStyle) continue
    if (/^<details>/.test(line)) { folded = true; height += 30; continue }
    if (/^<\/details>/.test(line)) { folded = false; continue }
    if (folded) continue
    const trimmed = line.trim()
    if (!trimmed || trimmed === '<main>' || trimmed === '</main>') continue
    if (/^`{3,}/.test(line)) { code = !code; if (code) height += 20; continue }
    if (code) { height += 20 * Math.max(1, Math.ceil(line.length / 95)); continue }
    // Syntax-highlighted Lean code blocks wrap cleanly inside the 800 px column;
    // measure only visible text (never span markup) so estimates stay tight.
    if (line.includes('<span class="line')) {
      if (line.includes('<pre')) height += 16
      const visible = line.replace(/<[^>]+>/g, '')
      height += 20 * Math.max(1, Math.ceil(visible.length / 92))
      continue
    }
    if (/^## /.test(line)) { height += 48; continue }
    if (/^### /.test(line)) { height += 36; continue }
    const visible = line.replace(/<[^>]+>/g, '').trim()
    if (!visible) continue
    height += 24 * Math.max(1, Math.ceil(visible.length / 95))
  }
  return Math.round(height)
}

function writePaperLeanSections(outDir, primary, sections) {
  const dir = join(outDir, paperLeanSectionsDir(primary))
  rmSync(dir, { recursive: true, force: true })
  const index = join(outDir, paperLeanIndexFile(primary))
  if (!sections.length) { rmSync(index, { force: true }); return }
  mkdirSync(dir, { recursive: true })
  const entries = sections.map(({ target, page, markdown }) => {
    const file = `${paperLeanSectionsDir(primary)}/${target}-p${page ?? 'none'}.md`
    writeFileSync(join(outDir, file), markdown)
    return { file, target, page, height: estimateSectionHeight(markdown) }
  })
  writeFileSync(index + '.tmp', JSON.stringify(entries))
  renameSync(index + '.tmp', index)
}

// A file and line, quietly: where the Lean is, clickable to open that source line on demand.
const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const fileLine = (path, line) => `<span role="button" tabindex="0" data-lean-file="${escapeHtml(path)}" data-lean-line="${line}" title="Open ${escapeHtml(path)}:${line}" style="color: #6a737d; font-size: 0.85em; cursor: pointer; border-bottom: 1px dotted #8b949e;">${escapeHtml(path)}:${line}</span>`
const STATUS = { checked: '✓ checked', partial: '◐ partial', stale: '↻ stale', 'check-failed': '✗ check failed', 'not-checked': '○ not checked' }
const PAIRING = { 'kind-mismatch': 'kind mismatch', fields: 'no block of its own: fields only', 'empty-header': 'Lean header with no declaration', none: 'no Lean counterpart' }
const LEAN_CONVENTION = /not printed|lean convention|lean wiring|not an assumption/i
const PAPER_TAG = /(?:^|[\s(,;])([A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_.\-]*[A-Za-z0-9_])/

function itemName(row) {
  const word = row.envName || (row.kind === 'equation' ? 'Eq.' : row.kind === 'section' ? 'Section' : '')
  const number = row.number ? (row.kind === 'equation' ? `(${row.number})` : row.number) : row.label
  return `${word} ${number}`.trim()
}

// A block's code without its header and quote lines: what Lean reads.
const leanCode = source => String(source).split('\n').filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()

/** Shorten repeated project-local namespace prefixes (`Root.Sub.Name` → `Name`)
 *  when unambiguous within the excerpt, returning both the shortened text and
 *  a tooltip map (`short` → `full`) so hovering shows the exact Lean name. */
export function shortenLeanNamespacesWithMap(text, rootNamespace) {
  const tooltips = new Map()
  if (!rootNamespace || !text) return { text: String(text || ''), tooltips }
  const escaped = rootNamespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}(?:\\.[A-Za-z_][A-Za-z0-9_']*)+`, 'g')
  const matches = [...String(text).matchAll(re)].map(m => m[0])
  if (!matches.length) return { text: String(text), tooltips }
  const byShort = new Map()
  for (const full of matches) {
    const short = full.split('.').at(-1)
    if (!byShort.has(short)) byShort.set(short, new Set())
    byShort.get(short).add(full)
  }
  const shortened = String(text).replace(re, full => {
    const parts = full.split('.')
    const short = parts.at(-1)
    const display = byShort.get(short)?.size === 1 ? short : parts.slice(-2).join('.')
    if (display !== full) tooltips.set(display, full)
    return display
  })
  return { text: shortened, tooltips }
}

export const shortenLeanNamespaces = (text, rootNamespace) =>
  shortenLeanNamespacesWithMap(text, rootNamespace).text

/** True when a line holds only implicit `{...}` and typeclass `[...]` binders
 *  (optionally preceded by `∀`), which are Lean plumbing rather than math. */
function isImplicitBinderLine(line) {
  let s = line.trim()
  if (!s) return false
  if (s.startsWith('∀')) s = s.slice(1).trim()
  if (!s || (s[0] !== '{' && s[0] !== '[')) return false
  let i = 0, groups = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (i >= s.length) break
    const open = s[i]
    if (open !== '{' && open !== '[') return false
    const close = open === '{' ? '}' : ']'
    let depth = 1
    i++
    while (i < s.length && depth > 0) {
      if (s[i] === open) depth++
      else if (s[i] === close) depth--
      i++
    }
    if (depth !== 0) return false
    groups++
  }
  return groups > 0
}

const PROOF_ELLIPSIS_LINE = /^\s*have\s+[A-Za-z_][A-Za-z0-9_']*\s*:=\s*⋯\s*;?\s*$/
const ANON_LET_LINE = /^\s*let\s+_\s*[:=]/

/** 0-based line index → plain-English hover explanation for boilerplate lines
 *  (dimmed at rest, restored to full opacity on hover so readers unfamiliar
 *  with Lean can still inspect them without clutter). */
function boilerplateLines(text, { isStructure = false } = {}) {
  const lines = String(text).split('\n')
  const dim = new Map()
  const PLUMBING_TIP = 'Lean typeclass / implicit-variable plumbing (hover to read clearly)'
  const INSTANCE_WIRING_TIP = 'Lean instance / probability-measure wiring (hover to read clearly)'
  const PROOF_WITNESS_TIP = 'Lean proof-term witness abbreviated by the pretty-printer (hover to read clearly)'
  const CONVENTION_TIP = 'Lean convention not printed in the paper (hover to read clearly)'
  let inWhere = false
  let dimField = false
  let anonLetIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!isStructure) {
      const trimmed = line.trim()
      const indent = line.search(/\S/)
      if (anonLetIndent >= 0) {
        if (trimmed && indent > anonLetIndent) {
          dim.set(i, INSTANCE_WIRING_TIP)
          continue
        }
        anonLetIndent = -1
      }
      if (ANON_LET_LINE.test(line)) {
        dim.set(i, INSTANCE_WIRING_TIP)
        anonLetIndent = indent
        continue
      }
      if (isImplicitBinderLine(line)) dim.set(i, PLUMBING_TIP)
      else if (PROOF_ELLIPSIS_LINE.test(line)) dim.set(i, PROOF_WITNESS_TIP)
      continue
    }
    if (!inWhere) {
      if (isImplicitBinderLine(line)) dim.set(i, PLUMBING_TIP)
      if (/\bwhere\b/.test(line.replace(/--.*$/, ''))) inWhere = true
      continue
    }
    const fieldMatch = /^\s+([^\s:(]+)\s*:/.exec(line.replace(/--.*$/, ''))
    if (fieldMatch && !/^\s*\|/.test(line)) {
      const comment = /--(.*)$/.exec(line)?.[1] || ''
      dimField = LEAN_CONVENTION.test(comment) && !PAPER_TAG.test(comment)
      if (dimField) dim.set(i, CONVENTION_TIP)
    } else if (dimField && /^\s/.test(line)) {
      dim.set(i, CONVENTION_TIP)
    } else {
      dimField = false
    }
  }
  return dim.size ? dim : null
}

/** Extract the authored theorem/lemma signature up to its proof (`:=`), keeping
 *  author binder names and inline audit comments while dropping the docstring
 *  (rendered separately), raw `-- >` quote lines, and the proof body. */
export function authoredTheoremSignature(declarationText) {
  if (!declarationText) return null
  const text = String(declarationText).replace(/^\s*\/--[\s\S]*?-\/\s*/, '')
  const rawLines = text.split('\n')
  const codeLines = maskLeanNonCode(text).split('\n')
  let depth = 0
  let cutLine = -1, cutCol = -1
  let inLetOrHave = false, letIndent = -1
  for (let i = 0; i < codeLines.length; i++) {
    const c = codeLines[i]
    const trimmed = c.trim()
    const indent = c.search(/\S/)
    if (trimmed && inLetOrHave && indent <= letIndent && !/^(?:let|have)\b/.test(trimmed)) {
      inLetOrHave = false
    }
    if (/^(?:let|have)\b/.test(trimmed) && depth === 0) {
      inLetOrHave = true
      letIndent = indent
    }
    for (let j = 0; j < c.length; j++) {
      const ch = c[j]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ':' && c[j + 1] === '=' && !inLetOrHave) {
        cutLine = i
        cutCol = j
        break
      }
    }
    if (cutLine >= 0) break
  }
  if (cutLine < 0) return null
  const kept = rawLines.slice(0, cutLine)
  const lastBefore = rawLines[cutLine].slice(0, cutCol).trimEnd()
  if (lastBefore) kept.push(lastBefore)
  const cleaned = kept.filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()
  return cleaned || null
}

/** Extract leading `/-- ... -/` Lean docstring from a declaration's text. */
function extractDocstring(declarationText) {
  const match = /^\s*\/--([\s\S]*?)-\//.exec(String(declarationText || ''))
  if (!match) return null
  return match[1].replace(/\s+/g, ' ').trim() || null
}

/** Skip docstrings that merely restate the item's heading and title. */
function isRedundantDocstring(doc, row) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const d = norm(doc)
  if (!d || d.length <= 24) return true
  const heading = norm(`${itemName(row)} ${row.title || ''}`)
  return d === heading || d === norm(itemName(row))
}

// Lean is drawn as the app draws a Lean document (lean-source-page.mjs), as
// one HTML block: markdown-it ends an HTML block at a blank line, and an
// empty Lean line is a span, never a blank line. Wrapped for the 800 px column.
function renderLeanExcerpt(raw, { rootNamespace = null, isStructure = false } = {}) {
  const cleaned = isStructure ? leanCode(raw) : String(raw).replace(/\s+$/, '')
  const { text: shortened, tooltips } = shortenLeanNamespacesWithMap(cleaned, rootNamespace)
  const dimLines = boilerplateLines(shortened, { isStructure })
  return leanCodeBlockHtml(shortened, { wrap: true, dimLines, tooltips })
}

const SECTION_STYLE = `<style>
.lean-bp { opacity: 0.42; transition: opacity 0.15s ease; }
.lean-bp:hover { opacity: 1; }
.lean-ns { text-decoration: underline dotted rgba(100,116,139,0.45); text-underline-offset: 2px; }
.lean-uses { font-size: 0.84em; color: #57606a; margin: 4px 0 10px; line-height: 1.8; }
.lean-use-chip { display: inline-block; padding: 0 6px; margin: 0 4px 2px 0; border-radius: 4px; background: rgba(100,116,139,0.09); color: #24292f; cursor: pointer; }
.lean-use-chip:hover { background: rgba(37,99,235,0.14); color: #1d4ed8; }
.lean-doc { font-size: 0.88em; color: #4b5563; margin: 2px 0 8px; line-height: 1.45; }
details { margin: 6px 0 10px; padding-left: 10px; border-left: 2px solid rgba(100,116,139,0.22); }
details > summary { cursor: pointer; color: #374151; font-size: 0.9em; padding: 2px 0; }
details > summary:hover { color: #111827; }
</style>`

function dominantNamespace(record) {
  const counts = new Map()
  for (const row of record.rows || []) {
    for (const block of row.lean?.blocks || []) {
      const name = block.check?.name || block.name || ''
      const dot = name.indexOf('.')
      if (dot > 0) {
        const root = name.slice(0, dot)
        counts.set(root, (counts.get(root) || 0) + 1)
      }
    }
  }
  let best = null, bestCount = 0
  for (const [root, count] of counts) {
    if (count > bestCount) { best = root; bestCount = count }
  }
  return best
}

const isCompactEquationStub = (row, folded) =>
  row.kind === 'equation' && row.lean.pairing === 'none' && !(folded.get(row.key)?.length)

/** One item: what Lean states for it, its status and where the block is. */
function itemMarkdown(row, { note = '', rootNamespace = null, uses = [] } = {}) {
  const out = []
  const lean = row.lean
  const theorem = lean.blocks.find(b => b.kind === 'theorem')
  const pairs = row.kind === 'claim' ? lean.blocks.filter(b => b.kind === 'theorem') : lean.blocks.filter(b => b.kind === 'structure' || b.kind === 'def')
  const plainMarks = [
    theorem?.check ? STATUS[theorem.check.status] || theorem.check.status : null,
    theorem?.check?.assumes?.length ? `assumes ${theorem.check.assumes.join(', ')}` : null,
    PAIRING[lean.pairing] || null,
  ].filter(Boolean).map(mark => `**${mark}**`)
  const externalHyps = lean.leanOnly.filter(item => item.role === 'hypothesis')
  if (externalHyps.length) {
    const links = externalHyps.map(item => {
      const tip = item.doc ? `${item.doc} (${item.path}:${item.line})` : `Open ${item.path}:${item.line}`
      return `<span role="button" tabindex="0" data-lean-file="${escapeHtml(item.path)}" data-lean-line="${item.line}" title="${escapeHtml(tip)}" style="color: #9a5b00; font-weight: 600; cursor: pointer; border-bottom: 1px dotted #9a5b00;">${escapeHtml(item.name)}</span>`
    }).join(', ')
    plainMarks.push(`<span style="color: #9a5b00; font-weight: 600;">⚠ assumed in Lean, not proved:</span> ${links}`)
  }
  const where = row.page ? ` · p. ${row.page}` : ''
  const anchor = row.label ? `<span id="${paperLeanAnchor(row.label)}" data-lean-label="${escapeHtml(row.label)}" data-lean-target="${escapeHtml(row.target)}"></span>` : ''
  out.push(`### ${anchor}${itemName(row)}${row.title && row.kind !== 'equation' ? ` · ${row.title}` : ''}${note ? `${where} · ${note}` : ''}`, '')
  if (plainMarks.length) out.push(plainMarks.join(' · '), '')
  if (uses.length) {
    const chips = uses.map(entry => {
      const dep = entry.target
      const depPage = dep.clip?.page ?? dep.page ?? null
      const pageLabel = depPage ? ` · p. ${depPage}` : ''
      const labelText = entry.label || itemName(dep)
      const tip = entry.tip || (() => {
        const leanNames = dep.lean?.blocks?.map(b => b.name).filter(Boolean) || []
        return leanNames.length
          ? `${leanNames.slice(0, 3).join(', ')} — jump to ${itemName(dep)}${pageLabel} in Paper ⇄ Lean`
          : `Jump to ${itemName(dep)}${pageLabel} in Paper ⇄ Lean`
      })()
      return `<span role="button" tabindex="0" class="lean-use-chip" data-lean-jump-label="${escapeHtml(dep.label)}" data-lean-jump-target="${escapeHtml(dep.target)}" data-lean-jump-page="${depPage ?? ''}" data-lean-from="${escapeHtml(itemName(row))}" title="${escapeHtml(tip)}">${escapeHtml(labelText)}${pageLabel}</span>`
    }).join('')
    out.push(`<div class="lean-uses">Uses: ${chips}</div>`, '')
  }
  for (const block of pairs) {
    const qualified = block.check?.name || block.name || ''
    const blockNs = qualified.includes('.') ? qualified.split('.')[0] : rootNamespace
    const displayName = block.name ? shortenLeanNamespaces(block.name, blockNs) : 'header only'
    const nameHtml = displayName !== block.name && block.name
      ? `<strong title="${escapeHtml(block.name)}">${escapeHtml(displayName)}</strong>`
      : `**${escapeHtml(displayName)}**`
    out.push(`${nameHtml} · ${block.kind}${block.part ? ` · ${block.part}` : ''} · ${fileLine(block.path, block.startLine)}`, '')
    if (block.kind === 'theorem' && block.check?.statement) {
      const doc = extractDocstring(block.declaration?.text)
      if (doc && !isRedundantDocstring(doc, row)) {
        out.push(`<p class="lean-doc">${escapeHtml(doc)}</p>`, '')
      }
    }
    // For SHA-verified checked/partial theorems, show the concise authored
    // signature (preserving binder names and inline audit notes) up front and
    // keep the raw kernel-elaborated type one click away below it.
    const verifiedStatus = block.check?.status === 'checked' || block.check?.status === 'partial'
    const authored = block.kind === 'theorem' && verifiedStatus && block.check?.statement
      ? authoredTheoremSignature(block.declaration?.text)
      : null
    if (authored) {
      out.push(renderLeanExcerpt(authored, { rootNamespace: blockNs, isStructure: false }), '')
      out.push('<details>', '<summary>Kernel-elaborated type</summary>', '')
      out.push(renderLeanExcerpt(block.check.statement, { rootNamespace: blockNs, isStructure: false }), '')
      out.push('</details>', '')
    } else {
      const text = block.check?.statement || block.declaration?.text || leanCode(block.source)
      if (text) out.push(renderLeanExcerpt(text, { rootNamespace: blockNs, isStructure: block.kind === 'structure' }), '')
    }
  }
  if (row.kind === 'claim') for (const block of lean.blocks.filter(b => b.kind === 'structure')) {
    const fieldCount = block.fields?.length || 0
    const countNote = fieldCount ? ` · ${fieldCount} fields` : ''
    const text = block.declaration?.text || leanCode(block.source)
    if (text) {
      out.push('<details>', `<summary><strong>${escapeHtml(block.name)}</strong> · bundled hypotheses${countNote}</summary>`, '')
      out.push(`${fileLine(block.path, block.startLine)}`, '')
      out.push(renderLeanExcerpt(text, { rootNamespace, isStructure: true }), '')
      out.push('</details>', '')
    } else {
      out.push(`Hypotheses bundled under this label: **${escapeHtml(block.name)}** · ${fileLine(block.path, block.startLine)}`, '')
    }
  }
  if (lean.fields.length) {
    out.push('Fields that name it:', '')
    for (const field of lean.fields) out.push(`- ${field.part ? `(${field.part}) ` : ''}${escapeHtml(`${field.structure}.${field.field}`)} · ${fileLine(field.path, field.line)}`)
    out.push('')
  }
  if (lean.hiddenFields.length) {
    out.push('<details>', `<summary>${lean.hiddenFields.length} Lean convention${lean.hiddenFields.length === 1 ? '' : 's'} not printed in paper</summary>`, '')
    for (const field of lean.hiddenFields) out.push(`- ${escapeHtml(`${field.structure}.${field.field}`)} · ${escapeHtml(field.comment)}`)
    out.push('</details>', '')
  }
  return out
}

/**
 * The paper's Lean, as one document read beside the paper: the items the
 * body results' statements reach, grouped by the paper page they are printed
 * on, in the order they appear there. What a proof needs beyond that is
 * listed, folded, under the item whose proof needs it.
 */
export function paperLeanSections(record) {
  const reached = record.rows.slice(0, record.reached).filter(row => !row.repeat)
  const byKey = new Map(reached.map(row => [row.key, row]))
  // The item a proof-only row is folded under: the nearest ancestor reached
  // without a proof edge, at the proof edge that first leaves it.
  const owner = row => {
    let found = null
    for (let at = row; at && at.parent; at = byKey.get(at.parent)) if (at.via === 'proof') found = at.parent
    return found
  }
  const folded = new Map()
  const shown = []
  for (const row of reached) {
    if (row.kind === 'section') continue
    const by = owner(row)
    if (by === null) { shown.push(row); continue }
    if (!folded.has(by)) folded.set(by, [])
    folded.get(by).push(row)
  }
  const byPage = new Map()
  for (const row of shown) {
    const key = row.clip ? `${row.target}\u0000${row.clip.page}` : `${row.target}\u0000`
    if (!byPage.has(key)) byPage.set(key, [])
    byPage.get(key).push(row)
  }
  const order = [...byPage.keys()].sort((a, b) => {
    const [ta, pa] = a.split('\u0000'), [tb, pb] = b.split('\u0000')
    const ia = record.targets.findIndex(t => t.target === ta), ib = record.targets.findIndex(t => t.target === tb)
    return ia - ib || (Number(pa) || Infinity) - (Number(pb) || Infinity)
  })
  const proofCount = [...folded.values()].reduce((n, rows) => n + rows.length, 0)
  const primary = record.targets[0]?.target
  const rootNamespace = dominantNamespace(record)
  const shownKeys = new Set(shown.map(r => r.key))
  const directChildren = new Map()
  for (const edge of record.rows.slice(0, record.reached)) {
    if (!edge.parent) continue
    if (!directChildren.has(edge.parent)) directChildren.set(edge.parent, [])
    directChildren.get(edge.parent).push(edge)
  }
  const usesForClaim = row => {
    if (row.kind !== 'claim') return []
    const rowPageKey = `${row.target}\u0000${row.clip?.page ?? ''}`
    const seen = new Set([row.key])
    const result = []
    const usable = target =>
      target && shownKeys.has(target.key)
      && `${target.target}\u0000${target.clip?.page ?? ''}` !== rowPageKey
      && !(target.kind === 'equation' && target.lean?.pairing === 'none')
    for (const edge of directChildren.get(row.key) || []) {
      if (edge.via !== 'statement' && edge.via !== 'lean') continue
      const target = byKey.get(edge.key)
      if (!target || seen.has(target.key)) continue
      seen.add(target.key)
      if (target.kind === 'section') {
        const members = []
        for (const m of directChildren.get(target.key) || []) {
          if (m.via !== 'section') continue
          const mt = byKey.get(m.key)
          if (!mt || seen.has(mt.key)) continue
          seen.add(mt.key)
          if (usable(mt)) members.push(mt)
        }
        if (members.length >= 3) {
          const secLabel = `${itemName(target)} (${members.length})`
          result.push({
            target: members[0],
            label: secLabel,
            tip: `${members.map(itemName).join(', ')} — jump to first in Paper ⇄ Lean`,
          })
        } else {
          for (const mt of members) result.push({ target: mt })
        }
        continue
      }
      if (usable(target)) result.push({ target })
    }
    return result
  }
  return order.map((key, index) => {
    const [target, pageText] = key.split('\u0000')
    const page = Number(pageText) || null
    const out = [SECTION_STYLE, '']
    if (index === 0) out.push(`What the body results use, beside the page it is printed on. Build ${record.revision.slice(0, 7)}.${proofCount ? ` ${proofCount} items used only in proofs are folded under the result whose proof uses them.` : ''}`, '')
    // The column already carries the title "Paper ⇄ Lean"; the heading names the page.
    out.push(`## ${page ? `p. ${page}` : 'No printed position'}${target !== primary ? ` · ${target}` : ''}`, '')
    // Source order within one file; a label's extent can be the whole page.
    const items = byPage.get(key).sort((a, b) => a.file && a.file === b.file ? a.line - b.line : (a.clip?.yTop ?? 0) - (b.clip?.yTop ?? 0))
    let eqStubs = []
    const flushEqStubs = () => {
      if (!eqStubs.length) return
      const labels = eqStubs.map(row =>
        `<span id="${paperLeanAnchor(row.label)}" data-lean-label="${escapeHtml(row.label)}" data-lean-target="${escapeHtml(row.target)}">${escapeHtml(itemName(row))}</span>`
      ).join(', ')
      out.push(`<p style="color: #6a737d; font-size: 0.85em; margin: 4px 0 10px;">No separate Lean block: ${labels}</p>`, '')
      eqStubs = []
    }
    for (const row of items) {
      if (isCompactEquationStub(row, folded)) {
        eqStubs.push(row)
        continue
      }
      flushEqStubs()
      out.push(...itemMarkdown(row, { rootNamespace, uses: usesForClaim(row) }))
      const proof = folded.get(row.key)
      if (!proof?.length) continue
      out.push('<details>', `<summary>Used in the proof of ${itemName(row)} · ${proof.length} items</summary>`, '')
      for (const used of proof) out.push(...itemMarkdown(used, { note: 'used in proof', rootNamespace }))
      out.push('</details>', '')
    }
    flushEqStubs()
    // In <main>, so the page reports its content's height (html-injector
    // contentHeight), not the frame's: a section is stacked by that height.
    return { target, page, markdown: anchorLeanLines(['<main>', '', ...out, '', '</main>'].join('\n')) }
  })
}

// Each Lean line is its own line of the section's Markdown, inside one HTML
// block the renderer passes through untouched. Give it that line's
// data-source-line, as the renderer gives its own blocks, so a highlight on
// a Lean line finds it and records where it is.
function anchorLeanLines(markdown) {
  return markdown.split('\n').map((line, index) => line.replace(/<span class="line([^"]*)"/, `<span class="line$1" data-source-line="${index + 1}"`)).join('\n')
}

/** The sections as one text: for reading and tests. */
export const paperLeanMarkdown = record => paperLeanSections(record).map(section => section.markdown).join('\n')

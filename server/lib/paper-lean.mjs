// The paper beside its Lean (shared/paper-lean-correspondence.mjs), written
// once per attributed build as `<primary>-paper-lean.json` in the project's
// output. The TeX is the render input the build just compiled; the Lean
// companions and their check records are read only from the accepted tree,
// as the paper's Lean readings are.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { paperLeanCorrespondence } from '../../shared/paper-lean-correspondence.mjs'
import { paperLeanAnchor } from '../../shared/paper-lean-anchor.mjs'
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
  const { rows, reached } = paperLeanCorrespondence({ targets, companions, records })
  const where = clips(outDir, targets)
  for (const row of rows) if (!row.repeat) row.clip = where.get(row.key) || null
  const record = { project: name, revision: sourceRevision, input: readingInput, targets: targets.map(t => ({ target: t.target, root: t.root })), reached, rows }
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(record))
  renameSync(tmp, file)
  // The same record as the document read beside the paper: one section per
  // paper page that has items, each to sit level with its page.
  writePaperLeanSections(outDir, mainFiles[0], paperLeanSections(record))
  log(`Paper ⇄ Lean: ${reached} rows from the body results, ${rows.length - reached} not reached`)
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
  let height = 60, code = false, folded = false
  for (const line of String(markdown).split('\n')) {
    if (/^<details>/.test(line)) { folded = true; height += 30; continue }
    if (/^<\/details>/.test(line)) { folded = false; continue }
    if (folded) continue
    const trimmed = line.trim()
    if (!trimmed || trimmed === '<main>' || trimmed === '</main>') continue
    if (/^`{3,}/.test(line)) { code = !code; if (code) height += 20; continue }
    if (code) { height += 20 * Math.max(1, Math.ceil(line.length / 95)); continue }
    // Syntax-highlighted Lean code blocks use white-space: pre with one
    // <span class="line"> per visual line; HTML markup must not inflate wrapping.
    if (line.includes('<span class="line"')) {
      if (line.includes('<pre')) height += 16
      height += 20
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

// Lean is drawn as the app draws a Lean document (lean-source-page.mjs), as
// one HTML block: markdown-it ends an HTML block at a blank line, and an
// empty Lean line is a span, never a blank line.
const code = text => leanCodeBlockHtml(String(text).replace(/\s+$/, ''))
// A file and line, quietly: where the Lean is, clickable to open that source line on demand.
const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const fileLine = (path, line) => `<span role="button" tabindex="0" data-lean-file="${escapeHtml(path)}" data-lean-line="${line}" title="Open ${escapeHtml(path)}:${line}" style="color: #6a737d; font-size: 0.85em; cursor: pointer; border-bottom: 1px dotted #8b949e;">${escapeHtml(path)}:${line}</span>`
const STATUS = { checked: '✓ checked', partial: '◐ partial', stale: '↻ stale', 'check-failed': '✗ check failed', 'not-checked': '○ not checked' }
const PAIRING = { 'kind-mismatch': 'kind mismatch', fields: 'no block of its own: fields only', 'empty-header': 'Lean header with no declaration', none: 'no Lean counterpart' }

function itemName(row) {
  const word = row.envName || (row.kind === 'equation' ? 'Eq.' : row.kind === 'section' ? 'Section' : '')
  const number = row.number ? (row.kind === 'equation' ? `(${row.number})` : row.number) : row.label
  return `${word} ${number}`.trim()
}

// A block's code without its header and quote lines: what Lean reads.
const leanCode = source => String(source).split('\n').filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()

/** One item: what Lean states for it, its status and where the block is. */
function itemMarkdown(row, note = '') {
  const out = []
  const lean = row.lean
  const theorem = lean.blocks.find(b => b.kind === 'theorem')
  const pairs = row.kind === 'claim' ? lean.blocks.filter(b => b.kind === 'theorem') : lean.blocks.filter(b => b.kind === 'structure' || b.kind === 'def')
  const marks = [
    theorem?.check ? STATUS[theorem.check.status] || theorem.check.status : null,
    theorem?.check?.assumes?.length ? `assumes ${theorem.check.assumes.join(', ')}` : null,
    PAIRING[lean.pairing] || null,
    ...lean.leanOnly.filter(item => item.role === 'hypothesis').map(item => `assumed in Lean, not proved: ${item.name}`),
  ].filter(Boolean)
  const where = row.page ? ` · p. ${row.page}` : ''
  const anchor = row.label ? `<span id="${paperLeanAnchor(row.label)}" data-lean-label="${escapeHtml(row.label)}"></span>` : ''
  out.push(`### ${anchor}${itemName(row)}${row.title && row.kind !== 'equation' ? ` · ${row.title}` : ''}${note ? `${where} · ${note}` : ''}`, '')
  if (marks.length) out.push(marks.map(mark => `**${mark}**`).join(' · '), '')
  for (const block of pairs) {
    out.push(`**${escapeHtml(block.name || 'header only')}** · ${block.kind}${block.part ? ` · ${block.part}` : ''} · ${fileLine(block.path, block.startLine)}`, '')
    const text = block.check?.statement || block.declaration?.text || leanCode(block.source)
    if (text) out.push(code(text), '')
  }
  if (row.kind === 'claim') for (const block of lean.blocks.filter(b => b.kind === 'structure')) {
    out.push(`Hypotheses bundled under this label: **${escapeHtml(block.name)}** · ${fileLine(block.path, block.startLine)}`, '')
  }
  if (lean.fields.length) {
    out.push('Fields that name it:', '')
    for (const field of lean.fields) out.push(`- ${field.part ? `(${field.part}) ` : ''}${escapeHtml(`${field.structure}.${field.field}`)} · ${fileLine(field.path, field.line)}`)
    out.push('')
  }
  if (lean.hiddenFields.length) {
    out.push('Lean conventions the paper does not print:', '')
    for (const field of lean.hiddenFields) out.push(`- ${escapeHtml(`${field.structure}.${field.field}`)} · ${escapeHtml(field.comment)}`)
    out.push('')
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
  return order.map((key, index) => {
    const [target, pageText] = key.split('\u0000')
    const page = Number(pageText) || null
    const out = []
    if (index === 0) out.push(`What the body results use, beside the page it is printed on. Build ${record.revision.slice(0, 7)}.${proofCount ? ` ${proofCount} items used only in proofs are folded under the result whose proof uses them.` : ''}`, '')
    // The column already carries the title "Paper ⇄ Lean"; the heading names the page.
    out.push(`## ${page ? `p. ${page}` : 'No printed position'}${target !== primary ? ` · ${target}` : ''}`, '')
    // Source order within one file; a label's extent can be the whole page.
    const items = byPage.get(key).sort((a, b) => a.file && a.file === b.file ? a.line - b.line : (a.clip?.yTop ?? 0) - (b.clip?.yTop ?? 0))
    for (const row of items) {
      out.push(...itemMarkdown(row))
      const proof = folded.get(row.key)
      if (!proof?.length) continue
      out.push('<details>', `<summary>Used in the proof of ${itemName(row)} · ${proof.length} items</summary>`, '')
      for (const used of proof) out.push(...itemMarkdown(used, 'used in proof'))
      out.push('</details>', '')
    }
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
  return markdown.split('\n').map((line, index) => line.replace('<span class="line">', `<span class="line" data-source-line="${index + 1}">`)).join('\n')
}

/** The sections as one text: for reading and tests. */
export const paperLeanMarkdown = record => paperLeanSections(record).map(section => section.markdown).join('\n')

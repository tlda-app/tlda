// The paper beside its Lean (shared/paper-lean-correspondence.mjs), written
// once per attributed build as `<primary>-paper-lean.json` in the project's
// output. The TeX is the render input the build just compiled; the Lean
// companions and their check records are read only from the accepted tree,
// as the paper's Lean readings are.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { paperLeanCorrespondence } from '../../shared/paper-lean-correspondence.mjs'
import { isCompanionPath } from '../../shared/tex-deps.mjs'
import { leanCheckRecordPath } from '../../shared/lean-check-record.mjs'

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
    rmSync(join(outDir, paperLeanMarkdownFile(mainFiles[0])), { force: true })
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
  // The same record as the document read beside the paper.
  const markdown = join(outDir, paperLeanMarkdownFile(mainFiles[0]))
  writeFileSync(markdown + '.tmp', paperLeanMarkdown(record))
  renameSync(markdown + '.tmp', markdown)
  log(`Paper ⇄ Lean: ${reached} rows from the body results, ${rows.length - reached} not reached`)
  return record
}

export const paperLeanMarkdownFile = primary => `${basename(primary, '.tex')}-paper-lean.md`

const fence = text => {
  const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map(m => m[0].length))
  return '`'.repeat(longest + 1)
}
const code = (text, language = 'lean') => { const f = fence(text); return `${f}${language}\n${String(text).replace(/\s+$/, '')}\n${f}` }
const STATUS = { checked: '✓ checked', partial: '◐ partial', stale: '↻ stale', 'check-failed': '✗ check failed', 'not-checked': '○ not checked' }
const PAIRING = { 'kind-mismatch': 'kind mismatch', fields: 'no block of its own: fields only', 'empty-header': 'Lean header with no declaration', none: 'no Lean counterpart' }

function itemName(row) {
  const word = row.envName || (row.kind === 'equation' ? 'Eq.' : row.kind === 'section' ? 'Section' : '')
  const number = row.number ? (row.kind === 'equation' ? `(${row.number})` : row.number) : row.label
  return `${word} ${number}`.trim()
}

// A block's code without its header and quote lines: what Lean reads.
const leanCode = source => String(source).split('\n').filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()

/**
 * The paper's Lean, as one document read beside the paper: the items the
 * body results reach, grouped by the paper page they are printed on, in the
 * order they appear there. Each item gives what Lean states for it (the
 * checked statement, or the source of a structure or def), its status, and
 * where the block is.
 */
export function paperLeanMarkdown(record) {
  // Items reached only through a proof are left out: the statement side is
  // what is compared here. They stay in the JSON record.
  const shown = record.rows.slice(0, record.reached).filter(row => !row.repeat)
  const byKey = new Map(shown.map(row => [row.key, row]))
  const viaProof = row => { for (let at = row; at; at = at.parent ? byKey.get(at.parent) : null) if (at.via === 'proof') return true; return false }
  const rows = shown.filter(row => row.kind !== 'section' && !viaProof(row))
  const proofOnly = shown.filter(row => row.kind !== 'section' && viaProof(row)).length
  const byPage = new Map()
  for (const row of rows) {
    const key = row.clip ? `${row.target}\u0000${row.clip.page}` : `${row.target}\u0000`
    if (!byPage.has(key)) byPage.set(key, [])
    byPage.get(key).push(row)
  }
  const order = [...byPage.keys()].sort((a, b) => {
    const [ta, pa] = a.split('\u0000'), [tb, pb] = b.split('\u0000')
    const ia = record.targets.findIndex(t => t.target === ta), ib = record.targets.findIndex(t => t.target === tb)
    return ia - ib || (Number(pa) || Infinity) - (Number(pb) || Infinity)
  })
  const out = [`# Paper ⇄ Lean`, '', `What the body results' statements use, by the page it is printed on. Build ${record.revision.slice(0, 7)}.${proofOnly ? ` ${proofOnly} items reached only through proofs are not shown.` : ''}`, '']
  const primary = record.targets[0]?.target
  for (const key of order) {
    const [target, page] = key.split('\u0000')
    out.push(`## ${page ? `p. ${page}` : 'No printed position'}${target !== primary ? ` · ${target}` : ''}`, '')
    // Source order within one file; a label's extent can be the whole page.
    const items = byPage.get(key).sort((a, b) => a.file && a.file === b.file ? a.line - b.line : (a.clip?.yTop ?? 0) - (b.clip?.yTop ?? 0))
    for (const row of items) {
      const lean = row.lean
      const theorem = lean.blocks.find(b => b.kind === 'theorem')
      const pairs = row.kind === 'claim' ? lean.blocks.filter(b => b.kind === 'theorem') : lean.blocks.filter(b => b.kind === 'structure' || b.kind === 'def')
      const marks = [
        theorem?.check ? STATUS[theorem.check.status] || theorem.check.status : null,
        theorem?.check?.assumes?.length ? `assumes ${theorem.check.assumes.join(', ')}` : null,
        PAIRING[lean.pairing] || null,
        ...lean.leanOnly.filter(item => item.role === 'hypothesis').map(item => `assumed in Lean, not proved: ${item.name}`),
      ].filter(Boolean)
      out.push(`### ${itemName(row)}${row.title && row.kind !== 'equation' ? ` · ${row.title}` : ''}`, '')
      if (marks.length) out.push(marks.map(mark => `**${mark}**`).join(' · '), '')
      for (const block of pairs) {
        out.push(`\`${block.name || 'header only'}\` · ${block.kind} · \`${block.path}:${block.startLine}\`${block.part ? ` · ${block.part}` : ''}`, '')
        const text = block.check?.statement || block.declaration?.text || leanCode(block.source)
        if (text) out.push(code(text), '')
      }
      if (row.kind === 'claim') for (const block of lean.blocks.filter(b => b.kind === 'structure')) {
        out.push(`Hypotheses bundled under this label: \`${block.name}\` · \`${block.path}:${block.startLine}\``, '')
      }
      if (lean.fields.length) {
        out.push('Fields that name it:', '')
        for (const field of lean.fields) out.push(`- ${field.part ? `(${field.part}) ` : ''}\`${field.structure}.${field.field}\` · \`${field.path}:${field.line}\``)
        out.push('')
      }
      if (lean.hiddenFields.length) {
        out.push('Lean conventions the paper does not print:', '')
        for (const field of lean.hiddenFields) out.push(`- \`${field.structure}.${field.field}\` · ${field.comment}`)
        out.push('')
      }
    }
  }
  return out.join('\n')
}

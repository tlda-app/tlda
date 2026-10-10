#!/usr/bin/env node
/**
 * plan-check — compare built output against the plan it was built from.
 *
 *   node bin/plan-check.mjs <plan.md> <deck-or-chapter.qmd> [more.qmd ...]
 *
 * The plan is a markdown list, one item per top-level bullet, as the plan
 * reader writes it (docs/spec/plan-from-conversation.md):
 *
 *   - Slide: the sampling distribution of the mean {settled=chat#9259636}
 *
 * The output units are the slide/section headings (#, ##, ###) of the .qmd
 * files. Each heading is matched to the plan item whose words it shares most.
 * The report lists EXTRAS (headings no plan item covers), DUPLICATES (a second
 * heading on an item already built, which is how a superseded version of a
 * slide comes back as an extra one) and GAPS (plan items no heading covers). It is advisory: a weak match is printed with its score so
 * a person or reviewer decides. Nothing is written to the source files.
 *
 * Exit status: 0 when there are no extras, duplicates or gaps, 1 otherwise, 2 on bad input.
 */
import { readFileSync } from 'node:fs'

const STOP = new Set(('a an the of to and or in on for with by is are be as at from this that it its ' +
  'slide section part we our your how why what when which vs versus').split(' '))

function words(text) {
  return String(text)
    .toLowerCase()
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\$[^$]*\$/g, ' math ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOP.has(w))
}

function overlap(a, b) {
  const A = new Set(a), B = new Set(b)
  if (!A.size || !B.size) return 0
  let n = 0
  for (const w of A) if (B.has(w)) n++
  return n / Math.min(A.size, B.size)
}

function planItems(text) {
  const items = []
  for (const line of text.split('\n')) {
    const m = /^-\s+(.*)$/.exec(line) // top-level bullets only
    if (!m) continue
    const settled = /\{settled=([^}]+)\}/.exec(m[1])?.[1] || null
    items.push({ n: items.length + 1, text: m[1].replace(/\{[^}]*\}/g, '').trim(), settled })
  }
  return items
}

function headings(file, text) {
  const out = []
  let fence = false
  let frontMatter = text.startsWith('---\n')
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (frontMatter) { if (i > 0 && /^(---|\.\.\.)\s*$/.test(line)) frontMatter = false; continue }
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue }
    if (fence) continue
    const m = /^(#{1,3})\s+(.*)$/.exec(line)
    if (m) out.push({ file, line: i + 1, text: m[2].replace(/\s*\{[^}]*\}\s*$/, '').trim() })
  }
  return out
}

const [planPath, ...sources] = process.argv.slice(2)
if (!planPath || sources.length === 0) {
  console.error('usage: node bin/plan-check.mjs <plan.md> <file.qmd> [more.qmd ...]')
  process.exit(2)
}
const items = planItems(readFileSync(planPath, 'utf8'))
if (items.length === 0) {
  console.error(`plan-check: no top-level "- " items in ${planPath}`)
  process.exit(2)
}
const units = sources.flatMap(f => headings(f, readFileSync(f, 'utf8')))

const THRESHOLD = 0.5
const extras = []
const byItem = new Map()
for (const u of units) {
  let best = null
  for (const it of items) {
    const score = overlap(words(u.text), words(it.text))
    if (!best || score > best.score) best = { it, score }
  }
  if (best && best.score >= THRESHOLD) {
    if (!byItem.has(best.it.n)) byItem.set(best.it.n, [])
    byItem.get(best.it.n).push({ u, ...best })
  } else {
    extras.push({ u, best })
  }
}
// One item, one heading: the best match builds the item; any other heading on
// the same item is a duplicate.
const matches = []
const duplicates = []
for (const list of byItem.values()) {
  list.sort((a, b) => b.score - a.score)
  matches.push(list[0])
  duplicates.push(...list.slice(1))
}
matches.sort((a, b) => a.u.line - b.u.line)
const gaps = items.filter(it => !byItem.has(it.n))

for (const { u, it, score } of matches) {
  console.log(`ok     ${u.file}:${u.line}  "${u.text}"  → item ${it.n}${score < 0.8 ? `  (weak match ${score.toFixed(2)})` : ''}`)
}
for (const { u, best } of extras) {
  console.log(`EXTRA  ${u.file}:${u.line}  "${u.text}"  — no plan item${best ? ` (closest: item ${best.it.n}, ${best.score.toFixed(2)})` : ''}`)
}
for (const { u, it, score } of duplicates) {
  console.log(`DUP    ${u.file}:${u.line}  "${u.text}"  — item ${it.n} is already built (match ${score.toFixed(2)}); likely a superseded version`)
}
for (const it of gaps) {
  console.log(`GAP    item ${it.n}: "${it.text}"${it.settled ? `  (settled ${it.settled})` : ''} — nothing built for it`)
}
console.log(`\n${units.length} heading(s), ${items.length} plan item(s): ${extras.length} extra, ${duplicates.length} duplicate(s), ${gaps.length} gap(s).`)
process.exit(extras.length || duplicates.length || gaps.length ? 1 : 0)

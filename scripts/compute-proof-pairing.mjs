#!/usr/bin/env node
/**
 * Compute theorem/proof pairing from a LaTeX document.
 *
 * Usage: node compute-proof-pairing.mjs <tex-file> <lookup.json> <output.json>
 *
 * Parses the TeX file to find theorem-like environments and proof environments,
 * matches them, and maps their line ranges to page/y-coordinates via the
 * synctex lookup table. Outputs proof-info.json.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { dirname, basename, join } from 'path'
import { sourceLabelTypes } from '../shared/tex-label-types.mjs'

const [texFile, lookupPath, outputPath, auxPathArg] = process.argv.slice(2)

if (!texFile || !lookupPath || !outputPath) {
  console.error('Usage: node compute-proof-pairing.mjs <tex-file> <lookup.json> <output.json> [aux-file]')
  process.exit(1)
}

const texContent = readFileSync(texFile, 'utf8')
const declaredTypes = sourceLabelTypes(texFile)
const rawLines = texContent.split('\n')
const lookup = JSON.parse(readFileSync(lookupPath, 'utf8'))

// Expand \input{} files inline and build a line→lookup-key mapping.
// This lets all parsing functions see input file content transparently,
// while mapLinesToRegions uses the right "file.tex:N" keys for lookup.
const texLines = []
const lineToKey = [] // lineToKey[i] = lookup key for texLines[i] (0-indexed)
const texDir = dirname(texFile)

for (let i = 0; i < rawLines.length; i++) {
  const line = rawLines[i]
  const m = line.match(/\\(?:input|include)\{([^}]+)\}/)
  if (m) {
    let name = m[1]
    if (!name.endsWith('.tex')) name += '.tex'
    const fullPath = join(texDir, name)
    if (existsSync(fullPath)) {
      const inputLines = readFileSync(fullPath, 'utf8').split('\n')
      const fname = basename(name)
      for (let j = 0; j < inputLines.length; j++) {
        texLines.push(inputLines[j])
        lineToKey.push(`${fname}:${j + 1}`)
      }
      continue
    }
  }
  texLines.push(line)
  lineToKey.push(`${i + 1}`) // main file: plain line number
}

// Parse .aux file for reference numbers AND page numbers (label → "E.2", page 5, etc.)
// Prefer the build dir's .aux (4th arg) — it's fresh from compilation.
// Fallback to tex source dir's .aux for standalone invocations.
const auxPath = auxPathArg || texFile.replace(/\.tex$/, '.aux')
const refNumbers = new Map()
const auxPages = new Map()
if (existsSync(auxPath)) {
  const auxContent = readFileSync(auxPath, 'utf8')
  // \newlabel{label}{{refnum}{page}{title}{...}{...}}
  const auxRe = /\\newlabel\{([^}@]+)\}\{\{([^}]*)\}\{([^}]*)\}\{([^}]*)\}/g
  let m
  while ((m = auxRe.exec(auxContent)) !== null) {
    const [, label, refnum, page, title] = m
    refNumbers.set(label, refnum)
    const pageNum = parseInt(page, 10)
    if (!isNaN(pageNum)) auxPages.set(label, { page: pageNum, title: title.trim() })
  }
}

/** Human-readable display name from aux file. "Lemma E.2", "(71)", etc. */
const TYPE_DISPLAY = {
  theorem: 'Theorem', lemma: 'Lemma', proposition: 'Proposition', corollary: 'Corollary',
  definition: 'Definition', assumption: 'Assumption', equation: '', scratch: '', condition: '',
}
function displayName(label, type) {
  const num = refNumbers.get(label)
  if (!num) return label // fallback to raw label
  const prefix = TYPE_DISPLAY[type]
  if (prefix === undefined) return label
  if (type === 'equation') return `(${num})`
  if (!prefix) return label
  return `${prefix} ${num}`
}

// --- Parse theorem-like environments ---

const THEOREM_TYPES = ['theorem', 'lemma', 'proposition', 'corollary', 'definition', 'assumption']
const BEGIN_RE = new RegExp(
  `\\\\begin\\{(${THEOREM_TYPES.join('|')})\\}(?:\\[([^\\]]+)\\])?`,
)
const END_RE = new RegExp(`\\\\end\\{(${THEOREM_TYPES.join('|')})\\}`)
const LABEL_RE = /\\label\{([^}]+)\}/
const LABEL_ALL_RE = /\\label\{([^}]+)\}/g
const BEGIN_PROOF_RE = /\\begin\{proof\}(?:\[([^\]]*)\])?/
const END_PROOF_RE = /\\end\{proof\}/
const REF_RE = /\\ref\{([^}]+)\}/g
const EQREF_RE = /\\eqref\{([^}]+)\}/g
const BODY_REF_RE = /\\(?:eq)?ref\{([^}]+)\}/g
// Citation commands for the INVALIDATION graph, which is a different relation
// from the reader-facing `dependencies[]` below. cleveref is case-significant
// and the plural forms take a comma-separated label list, so callers split the
// capture. `bregman-lower-bound.tex` is written almost entirely in \Cref, which
// BODY_REF_RE cannot see.
const CITE_REF_RE = /\\(?:eqref|ref|[Cc]refs?)\{([^}]+)\}/g

// Equation-like environments (including starred variants)
const EQUATION_ENVS = ['equation', 'align', 'gather', 'multline', 'flalign', 'alignat']
const BEGIN_EQ_RE = new RegExp(
  `\\\\begin\\{(${EQUATION_ENVS.join('|')})\\*?\\}`,
)
const END_EQ_RE = new RegExp(
  `\\\\end\\{(${EQUATION_ENVS.join('|')})\\*?\\}`,
)

/**
 * Find all theorem-like environments with their line ranges, labels, and titles.
 */
function findStatements() {
  const statements = []
  let i = 0
  while (i < texLines.length) {
    const line = texLines[i]
    const m = line.match(BEGIN_RE)
    if (m) {
      const type = m[1]
      const title = m[2] || null
      const startLine = i + 1 // 1-indexed

      // Look for \label in the next few lines
      let label = null
      const labelLine = line.match(LABEL_RE)
      if (labelLine) {
        label = labelLine[1]
      } else {
        // Check next 3 lines for label
        for (let j = i + 1; j < Math.min(i + 4, texLines.length); j++) {
          const lm = texLines[j].match(LABEL_RE)
          if (lm) { label = lm[1]; break }
          if (texLines[j].match(END_RE)) break
        }
      }

      // Find matching \end
      let endLine = startLine
      let depth = 1
      for (let j = i + 1; j < texLines.length; j++) {
        if (texLines[j].match(new RegExp(`\\\\begin\\{${type}\\}`))) depth++
        if (texLines[j].match(new RegExp(`\\\\end\\{${type}\\}`))) {
          depth--
          if (depth === 0) {
            endLine = j + 1 // 1-indexed
            break
          }
        }
      }

      statements.push({ type, title, label, startLine, endLine })
      i = endLine // skip past \end
    } else {
      i++
    }
  }
  return statements
}

/**
 * Find all proof environments with their line ranges and any references in the title.
 */
function findProofs() {
  const proofs = []
  let i = 0
  while (i < texLines.length) {
    const line = texLines[i]
    const m = line.match(BEGIN_PROOF_RE)
    if (m) {
      const proofTitle = m[1] || null
      const startLine = i + 1 // 1-indexed

      // Extract \ref{} from proof title and first few lines
      const refs = []
      if (proofTitle) {
        let rm
        const refsInTitle = new RegExp(REF_RE.source, 'g')
        while ((rm = refsInTitle.exec(proofTitle)) !== null) {
          refs.push(rm[1])
        }
      }
      // Also check the first line for refs (sometimes \begin{proof}[Proof of Theorem~\ref{thm:foo}])
      {
        let rm
        const refsInLine = new RegExp(REF_RE.source, 'g')
        while ((rm = refsInLine.exec(line)) !== null) {
          refs.push(rm[1])
        }
      }

      // Find matching \end{proof}
      let endLine = startLine
      let depth = 1
      for (let j = i + 1; j < texLines.length; j++) {
        if (texLines[j].match(BEGIN_PROOF_RE)) depth++
        if (texLines[j].match(END_PROOF_RE)) {
          depth--
          if (depth === 0) {
            endLine = j + 1
            break
          }
        }
      }

      proofs.push({ proofTitle, startLine, endLine, refs })
      i = endLine
    } else {
      i++
    }
  }
  return proofs
}

/**
 * Build a global label map: label → { type, startLine, endLine }.
 * Covers theorem-like environments AND equation-like environments.
 */
function buildGlobalLabelMap(statements) {
  const globalLabels = new Map()

  // Add all statement labels
  for (const s of statements) {
    if (s.label) {
      globalLabels.set(s.label, {
        type: s.type,
        startLine: s.startLine,
        endLine: s.endLine,
      })
    }
  }

  // Scan for equation environments and their labels
  let i = 0
  while (i < texLines.length) {
    const line = texLines[i]
    const m = line.match(BEGIN_EQ_RE)
    if (m) {
      const envType = m[1]
      const startLine = i + 1 // 1-indexed

      // Find matching \end
      const endRe = new RegExp(`\\\\end\\{${envType}\\*?\\}`)
      let endLine = startLine
      for (let j = i; j < texLines.length; j++) {
        if (j > i && texLines[j].match(endRe)) {
          endLine = j + 1
          break
        }
      }

      // Scan all lines in the environment for labels
      for (let j = i; j < endLine && j < texLines.length; j++) {
        let lm
        const re = new RegExp(LABEL_ALL_RE.source, 'g')
        while ((lm = re.exec(texLines[j])) !== null) {
          if (!globalLabels.has(lm[1])) {
            globalLabels.set(lm[1], {
              type: 'equation',
              startLine,
              endLine,
            })
          }
        }
      }

      i = endLine
    } else {
      // Also catch standalone \label on lines outside environments (e.g. inside \[ \])
      // but only if not already captured
      const lm = line.match(LABEL_RE)
      if (lm && !globalLabels.has(lm[1])) {
        globalLabels.set(lm[1], {
          type: inferLabelType(lm[1]),
          startLine: i + 1,
          endLine: i + 1,
        })
      }
      i++
    }
  }

  return globalLabels
}

/**
 * Use the declared environment. Retain prefix inference only for labels whose
 * environment was not recoverable from the source (for example macro output).
 */
function inferLabelType(label) {
  if (declaredTypes.has(label)) return declaredTypes.get(label)
  const prefix = label.split(':')[0]
  const prefixMap = {
    eq: 'equation', thm: 'theorem', lem: 'lemma', prop: 'proposition',
    cor: 'corollary', def: 'definition', asn: 'assumption', asm: 'assumption',
    sec: 'section', subsec: 'section', fig: 'figure', tab: 'table',
    scratch: 'scratch', cond: 'condition', ass: 'assumption',
  }
  return prefixMap[prefix] || 'unknown'
}

/**
 * Scan a line range for \ref{} and \eqref{} references (ordered, deduped).
 */
function scanRefsInRange(startLine, endLine) {
  const seen = new Set()
  const refs = []
  for (let line = startLine - 1; line < endLine - 1 && line < texLines.length; line++) {
    let m
    const re = new RegExp(BODY_REF_RE.source, 'g')
    while ((m = re.exec(texLines[line])) !== null) {
      if (!seen.has(m[1])) {
        seen.add(m[1])
        refs.push(m[1])
      }
    }
  }
  return refs
}

/**
 * Labels cited from a line range under CITE_REF_RE, deduped, comma-lists split.
 * Separate from scanRefsInRange because that one feeds the reader-facing
 * dependency thumbnails and must keep its narrower pattern.
 */
function scanCitationsInRange(startLine, endLine) {
  const seen = new Set()
  for (let line = startLine - 1; line < endLine && line < texLines.length; line++) {
    const re = new RegExp(CITE_REF_RE.source, 'g')
    let m
    while ((m = re.exec(texLines[line])) !== null) {
      for (const label of m[1].split(',')) {
        const trimmed = label.trim()
        if (trimmed) seen.add(trimmed)
      }
    }
  }
  return [...seen]
}

/**
 * Dependencies for the INVALIDATION graph: labels this pair's PROOF cites.
 *
 * Deliberately different from resolveDependencies() in three ways, each of which
 * is wrong for one of the two consumers and right for the other:
 *   - scans the proof range, not the statement range — invalidation flows along
 *     "this proof rested on that result", which is what a proof cites;
 *   - uses CITE_REF_RE, so \Cref is visible;
 *   - does no page-distance pruning — a proof on the same page as the lemma it
 *     cites is still invalidated when that lemma changes. The thumbnails skip
 *     those because the reader can already see them; invalidation cannot.
 */
function resolveProofDependencies(proof, statement, globalLabels) {
  const excludeTypes = new Set(['section', 'figure', 'table', 'unknown'])
  const deps = []
  for (const ref of scanCitationsInRange(proof.startLine, proof.endLine)) {
    if (ref === statement.label) continue
    const info = globalLabels.get(ref)
    if (!info || excludeTypes.has(info.type)) continue
    deps.push({ label: ref, type: info.type })
  }
  return deps
}

/**
 * File-relative anchor for an expanded-document line range.
 *
 * texLines is the \input-expanded document, so its indices are not line numbers
 * in any file that exists on disk — in bregman-lower-bound.tex the offset
 * reaches 1873 lines. lineToKey already carries the mapping this parser used for
 * synctex lookups ("body.tex:412" for included files, "412" for the main file);
 * emitting it is what lets a consumer anchor an edit it knows in file
 * coordinates. Returns null when a range spans more than one file, which no
 * theorem statement does.
 */
function fileAnchor(startLine, endLine) {
  const parse = (line) => {
    const key = lineToKey[line - 1]
    if (key == null) return null
    const match = String(key).match(/^(?:(.+):)?(\d+)$/)
    if (!match) return null
    return { file: match[1] || null, line: Number(match[2]) }
  }
  const lo = parse(startLine)
  const hi = parse(endLine)
  if (!lo || !hi || lo.file !== hi.file) return null
  return { file: lo.file, startLine: lo.line, endLine: hi.line }
}

/** Short type abbreviations for display */
const TYPE_ABBREV = {
  theorem: 'thm', lemma: 'lem', proposition: 'prop', corollary: 'cor',
  definition: 'def', assumption: 'asn', equation: 'eq',
}

/**
 * Resolve statement refs to dependency objects with regions and page distances.
 */
function resolveDependencies(proof, statement, proofRegions, globalLabels) {
  const bodyRefs = scanRefsInRange(statement.startLine, statement.endLine)
  const selfLabel = statement.label
  const proofPages = new Set(proofRegions.map(r => r.page))

  // Labels to exclude: self, sections, figures, tables
  const excludeTypes = new Set(['section', 'figure', 'table', 'unknown'])

  const deps = []
  for (const ref of bodyRefs) {
    if (ref === selfLabel) continue
    const info = globalLabels.get(ref)
    if (!info) continue
    if (excludeTypes.has(info.type)) continue

    const regions = mapLinesToRegions(info.startLine, info.endLine)
    if (regions.length === 0) continue

    const depPages = new Set(regions.map(r => r.page))

    // Skip same-page deps (all dep pages are proof pages)
    let allSamePage = true
    for (const dp of depPages) {
      if (!proofPages.has(dp)) { allSamePage = false; break }
    }
    if (allSamePage) continue

    // Compute minimum page distance from any proof page to any dep page
    let minDist = Infinity
    for (const pp of proofPages) {
      for (const dp of depPages) {
        minDist = Math.min(minDist, Math.abs(pp - dp))
      }
    }

    // Skip deps on the same page as any proof page (reader can already see them)
    if (minDist === 0) continue

    const shortType = TYPE_ABBREV[info.type] || info.type
    deps.push({
      label: ref,
      displayLabel: displayName(ref, info.type),
      type: info.type,
      shortType,
      region: regions[0], // primary region
      pageDist: minDist,
    })
  }

  // Sort by page distance descending (furthest first)
  deps.sort((a, b) => b.pageDist - a.pageDist)

  // Deduplicate by label (already unique from Set, but just in case)
  return deps
}

/**
 * Match proofs to statements.
 * Strategy:
 * 1. If proof has \ref{label} in its title, match to the statement with that label
 * 2. Otherwise, match to the closest preceding statement (implicit: proof follows theorem)
 */
function matchProofsToStatements(statements, proofs) {
  const labelMap = new Map()
  for (const s of statements) {
    if (s.label) labelMap.set(s.label, s)
  }

  const pairs = []
  const usedStatements = new Set()

  for (const proof of proofs) {
    let matched = null

    // Strategy 1: explicit ref in proof title
    for (const ref of proof.refs) {
      if (labelMap.has(ref)) {
        matched = labelMap.get(ref)
        break
      }
    }

    // Strategy 2: implicit — find closest preceding statement
    if (!matched) {
      let best = null
      let bestDist = Infinity
      for (const s of statements) {
        const dist = proof.startLine - s.endLine
        if (dist >= 0 && dist < bestDist) {
          bestDist = dist
          best = s
        }
      }
      // Only use implicit matching if the gap is small (< 10 lines)
      // or if the statement hasn't been matched yet
      if (best && (bestDist < 10 || !usedStatements.has(best.label))) {
        matched = best
      }
    }

    if (matched) {
      usedStatements.add(matched.label)
      pairs.push({ statement: matched, proof })
    }
  }

  return pairs
}

/**
 * Map a line range to page/y-coordinate regions using the lookup table.
 */
function mapLinesToRegions(startLine, endLine) {
  const pageRanges = new Map() // page -> { yMin, yMax }

  for (let line = startLine; line <= endLine; line++) {
    // Use lineToKey mapping for multi-file lookup support
    const key = lineToKey[line - 1] || line.toString()
    const entry = lookup.lines[key]
    if (!entry) continue

    const page = entry.page
    if (!pageRanges.has(page)) {
      pageRanges.set(page, { yMin: entry.y, yMax: entry.y })
    } else {
      const r = pageRanges.get(page)
      r.yMin = Math.min(r.yMin, entry.y)
      r.yMax = Math.max(r.yMax, entry.y)
    }
  }

  const results = []
  for (const [page, range] of pageRanges) {
    results.push({
      page,
      yTop: range.yMin - 10,
      yBottom: range.yMax + 20, // extra padding for last line of text
    })
  }

  results.sort((a, b) => a.page - b.page)
  return results
}

// --- Main ---

const statements = findStatements()
const proofs = findProofs()
const matched = matchProofsToStatements(statements, proofs)
const globalLabels = buildGlobalLabelMap(statements)

console.log(`  Found ${statements.length} theorem-like environments, ${proofs.length} proofs`)
console.log(`  Matched ${matched.length} theorem/proof pairs`)
console.log(`  Global label map: ${globalLabels.size} labels`)

const pairs = []

for (const { statement, proof } of matched) {
  const statementRegions = mapLinesToRegions(statement.startLine, statement.endLine)
  const proofRegions = mapLinesToRegions(proof.startLine, proof.endLine)

  if (statementRegions.length === 0 || proofRegions.length === 0) continue

  // Check if statement and proof are on the same page
  const statementPages = new Set(statementRegions.map(r => r.page))
  const proofPages = new Set(proofRegions.map(r => r.page))
  const samePage = statementPages.size === 1 && proofPages.size === 1 &&
    [...statementPages][0] === [...proofPages][0]

  // Display title from .aux file (e.g. "Lemma E.2") or fallback to raw label
  const displayTitle = statement.label
    ? displayName(statement.label, statement.type)
    : statement.type

  // Resolve dependencies from proof body refs
  const dependencies = resolveDependencies(proof, statement, proofRegions, globalLabels)

  pairs.push({
    id: statement.label || `${statement.type}-L${statement.startLine}`,
    type: statement.type,
    title: displayTitle,
    statementLines: [statement.startLine, statement.endLine],
    statementRegion: statementRegions[0], // primary region (first page)
    statementRegions,
    proofLines: [proof.startLine, proof.endLine],
    proofRegions,
    samePage,
    dependencies,
    // For the invalidation graph — see resolveProofDependencies/fileAnchor.
    // statementLines above are expanded-document indices; statementAnchor is the
    // same range in coordinates a file on disk actually has.
    proofDependencies: resolveProofDependencies(proof, statement, globalLabels),
    statementAnchor: fileAnchor(statement.startLine, statement.endLine),
  })
}

// Build lineRefs: for each line with \ref/\eqref, store ordered labels
// Keys match lookup.json keys (plain number for main file, "file.tex:N" for input files)
const lineRefs = {}
const excludeRefTypes = new Set(['section', 'figure', 'table'])
for (let i = 0; i < texLines.length; i++) {
  const key = lineToKey[i] || `${i + 1}`
  let m
  const re = new RegExp(BODY_REF_RE.source, 'g')
  const refs = []
  while ((m = re.exec(texLines[i])) !== null) {
    const label = m[1]
    const info = globalLabels.get(label)
    // Skip section/figure/table refs, keep unknown (might still be useful)
    if (info && excludeRefTypes.has(info.type)) continue
    refs.push(label)
  }
  if (refs.length > 0) lineRefs[key] = refs
}

// Build labelRegions: label → region for all resolvable labels
const labelRegions = {}
for (const [label, info] of globalLabels) {
  if (excludeRefTypes.has(info.type)) continue
  const regions = mapLinesToRegions(info.startLine, info.endLine)
  if (regions.length > 0) {
    // SyncTeX may place an environment's closing line on an earlier page.
    // The compiled label identifies the page containing the reference target.
    const region = regions.find(r => r.page === auxPages.get(label)?.page) || regions[0]
    labelRegions[label] = {
      ...region,
      type: info.type,
      displayLabel: displayName(label, info.type),
    }
  }
}

const texParsedCount = Object.keys(labelRegions).length

// Backfill labelRegions from .aux for labels not captured by tex parsing.
// Custom environments like \begin{scratch}{label}{...} emit \label via macros
// that aren't visible in the raw source — the .aux file is the only authority.
for (const [label, auxInfo] of auxPages) {
  if (labelRegions[label]) continue
  const type = label.includes(':') ? label.split(':')[0] : 'label'
  if (excludeRefTypes.has(type)) continue

  // Try to find y-coordinates by scanning the lookup for this label's page.
  // Search for the label text in lookup content (may appear as \label{X} or
  // as an environment argument like \begin{scratch}{X}).
  let yTop = 0, yBottom = 50
  const page = auxInfo.page

  for (const [key, entry] of Object.entries(lookup.lines)) {
    if (entry.page === page && entry.content && entry.content.includes(label)) {
      yTop = entry.y - 10
      yBottom = entry.y + 20
      break
    }
  }
  if (yTop === 0) {
    for (const [key, entry] of Object.entries(lookup.lines)) {
      if (entry.page === page) {
        yTop = entry.y - 10
        yBottom = entry.y + 20
        break
      }
    }
  }

  labelRegions[label] = {
    page,
    yTop,
    yBottom,
    type: inferLabelType(label),
    displayLabel: displayName(label, inferLabelType(label)),
  }
}

const output = {
  meta: {
    texFile,
    generated: new Date().toISOString(),
  },
  pairs,
  lineRefs,
  labelRegions,
}

writeFileSync(outputPath, JSON.stringify(output, null, 2))

const crossPage = pairs.filter(p => !p.samePage).length
const totalDeps = pairs.reduce((sum, p) => sum + p.dependencies.length, 0)
console.log(`  ${pairs.length} pairs total, ${crossPage} cross-page, ${totalDeps} dependencies`)
const auxBackfillCount = Object.keys(labelRegions).length - texParsedCount
console.log(`  ${Object.keys(lineRefs).length} lines with refs, ${Object.keys(labelRegions).length} label regions (${texParsedCount} from tex, ${auxBackfillCount} from .aux backfill)`)
console.log(`  ${refNumbers.size} ref numbers from .aux file`)
console.log(`  Written to ${outputPath}`)

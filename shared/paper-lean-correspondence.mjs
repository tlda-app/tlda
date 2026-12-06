// The paper beside its Lean, ordered from the body results: what each body
// result's statement cites, then what Lean's statement takes, then what its
// proof cites, depth first, each item once. Items no body result reaches are
// listed after them. Everything here reads text; nothing runs Lean, and the
// pairing it reports is the author's (block headers and field comments), set
// beside the paper so a reader can judge it.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { maskLeanNonCode, maskTexComments, parseSymbolicBlocks, readingsInHeader } from './symbolic-reading.mjs'
import { leanCheckRecordPath, leanCheckStatus, parseLeanCheckRecord } from './lean-check-record.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')

// ---------------------------------------------------------------- the paper

/** A TeX root with its \input/\include files spliced in place, comments blanked.
 * `segments` map offsets in `text` back to file offsets. */
export function linearizeTex(root, read, { depth = 24 } = {}) {
  const base = path.posix.dirname(root)
  const segments = []
  let text = ''
  const visit = (file, stack) => {
    const content = read(file)
    if (typeof content !== 'string') return
    const masked = maskTexComments(content)
    let at = 0
    const keep = end => {
      if (end <= at) return
      segments.push({ file, textStart: text.length, fileStart: at, length: end - at })
      text += masked.slice(at, end)
    }
    for (const match of masked.matchAll(/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g)) {
      keep(match.index)
      at = match.index + match[0].length
      let name = path.posix.normalize(path.posix.join(base, match[1].trim()))
      if (!/\.[A-Za-z]+$/.test(name)) name += '.tex'
      if (stack.length < depth && !stack.includes(name)) visit(name, [...stack, name])
    }
    keep(masked.length)
  }
  visit(root, [root])
  const appendix = /\\appendix\b/.exec(text)?.index ?? null
  return { text, segments, appendix }
}

/** File and 1-based line of an offset in the linearized text. */
export function sourcePosition({ segments }, offset, read) {
  const segment = segments.find(s => offset >= s.textStart && offset < s.textStart + s.length)
  if (!segment) return null
  const fileOffset = segment.fileStart + offset - segment.textStart
  const content = read(segment.file) || ''
  return { file: segment.file, line: content.slice(0, fileOffset).split('\n').length }
}

const CLAIM = /^(theorem|lemma|proposition|corollary|claim|conjecture|thm|lem|prop|cor)s?\*?$/i
const ASSUMPTION = /^(assumption|condition|hypothesis|setting|assum|as|cond)s?\*?$/i
const DEFINITION = /^(definition|defn|def)s?\*?$/i
const EQUATION = /^(equation|align|gather|multline|eqnarray|flalign|alignat|subequations)\*?$/i
const HEADING = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph']

/** The kind a paper item has: from what \Cref prints for it where the theorem
 * map knows, else from the environment it is in. */
export function paperKind(envName, environment, isHeading) {
  const name = String(envName || '').trim()
  if (/^(theorem|lemma|proposition|corollary|claim|conjecture)$/i.test(name)) return 'claim'
  if (/^(assumption|condition|hypothesis|setting)$/i.test(name)) return 'assumption'
  if (/^definition$/i.test(name)) return 'definition'
  if (isHeading) return 'section'
  if (!environment) return null
  if (CLAIM.test(environment)) return 'claim'
  if (ASSUMPTION.test(environment)) return 'assumption'
  if (DEFINITION.test(environment)) return 'definition'
  if (EQUATION.test(environment)) return 'equation'
  return null
}

function scanStructure(text) {
  const environments = [], stack = [], headings = []
  for (const match of text.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
    if (match[1] === 'begin') {
      const title = /^\s*\[([^\]]*)\]/.exec(text.slice(match.index + match[0].length, match.index + match[0].length + 600))
      stack.push({ name: match[2].trim(), start: match.index, bodyStart: match.index + match[0].length, title: title?.[1] ?? null })
    } else {
      const at = stack.findLastIndex(item => item.name === match[2].trim())
      if (at < 0) continue
      const [env] = stack.splice(at)
      environments.push({ ...env, end: match.index + match[0].length })
    }
  }
  for (const match of text.matchAll(/\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g)) {
    headings.push({ start: match.index, titleEnd: match.index + match[0].length, end: text.length, rank: HEADING.indexOf(match[1]) })
  }
  headings.sort((a, b) => a.start - b.start)
  for (let i = 0; i < headings.length; i++) headings[i].end = headings.slice(i + 1).find(h => h.rank <= headings[i].rank)?.start ?? text.length
  return { environments, headings }
}

const REF = /\\(ref|cref|Cref|eqref|autoref|labelcref|crefrange|Crefrange|cpageref)\*?\s*\{([^{}]+)\}(?:\s*\{([^{}]+)\})?/g
const DASH = /^\s*(?:~?(?:--|–|—|-)~?|\\textendash\s*)\s*(?=\\(?:ref|cref|Cref|eqref)\*?\s*\{)/

/** The labels a passage cites, in order; `a--b` and \crefrange are ranges. */
export function citedLabels(text) {
  const out = []
  const matches = [...text.matchAll(REF)]
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]
    if (/range$/.test(match[1]) && match[3]) { out.push({ from: match[2].trim(), to: match[3].trim() }); continue }
    const labels = match[2].split(',').map(label => label.trim()).filter(Boolean)
    const next = matches[i + 1]
    const dash = DASH.exec(text.slice(match.index + match[0].length))
    if (labels.length === 1 && next && dash && next.index === match.index + match[0].length + dash[0].length) {
      out.push({ from: labels[0], to: next[2].split(',')[0].trim() })
      i++
      continue
    }
    for (const label of labels) out.push({ label })
  }
  return out
}

/** One TeX target's labelled items, in document order. */
export function paperItems({ target, root, read, theoremMap = {}, body = false }) {
  const linear = linearizeTex(root, read)
  const { text, appendix } = linear
  const { environments, headings } = scanStructure(text)
  const prefixes = new Map([...text.matchAll(/\\externaldocument\s*\[([^\]]+)\]\s*\{([^{}]+)\}/g)]
    .map(match => [match[1], path.posix.basename(match[2].trim(), '.tex')]))
  const items = []
  const skipped = []
  const proofs = environments.filter(env => /^proof\*?$/.test(env.name))
  for (const match of text.matchAll(/\\label\s*\{([^{}]+)\}/g)) {
    const label = match[1].trim(), at = match.index
    const enclosing = environments.filter(env => env.start <= at && env.end > at && !/^(document|proof\*?)$/.test(env.name))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))
    const mapped = theoremMap[label] || {}
    // An environment is known by its name, or, for one a document declares
    // itself (`\newtheorem{theoremprime}{Theorem}`), by the kind the theorem
    // map gives the label inside it.
    const env = enclosing.find(e => paperKind(null, e.name))
      || (paperKind(mapped.envName) ? enclosing[0] : null) || null
    const heading = !env && headings.filter(h => h.start <= at && at - h.titleEnd < 200).at(-1)
    const kind = paperKind(mapped.envName, env?.name, !!heading)
    if (!kind) continue
    // A labelled item with no environment or heading to draw its range from is
    // left out and named, never allowed to end the whole correspondence.
    if (!env && !heading) { skipped.push(label); continue }
    const range = env ? { start: env.start, end: env.end } : { start: heading.start, end: heading.end }
    const position = sourcePosition(linear, range.start, read)
    const last = sourcePosition(linear, Math.max(range.start, (env ? env.end : heading.titleEnd) - 1), read)
    items.push({ target, label, kind, environment: env?.name || null, offset: at, range,
      body: body && (appendix === null || at < appendix),
      envName: mapped.envName || null, number: mapped.number || null, title: mapped.title || null, page: mapped.page || null,
      file: position?.file || null, line: position?.line || null, endLine: last?.line || null })
  }
  const byLabel = new Map(items.map(item => [item.label, item]))
  // A proof belongs to the item it names in its title, or to the item just
  // before it when it has no title.
  for (const proof of proofs) {
    const titled = proof.title !== null ? citedLabels(proof.title).flatMap(c => c.label ? [c.label] : []) : []
    const owners = titled.length ? titled : (() => {
      const before = items.filter(item => item.range.end <= proof.start && /^\s*$/.test(text.slice(item.range.end, proof.start)))
      return before.length ? [before.at(-1).label] : []
    })()
    for (const owner of owners) {
      const ownerItem = byLabel.get(owner)
      const proofText = text.slice(proof.bodyStart + (proof.title !== null ? proof.title.length + 2 : 0), proof.end)
      const entry = { owner, ownerPrefix: null, cites: citedLabels(proofText) }
      // A title citing another document's label (`main:th:x`) attaches the
      // proof there.
      if (!ownerItem) for (const [prefix, other] of prefixes) if (owner.startsWith(prefix)) { entry.owner = owner.slice(prefix.length); entry.ownerPrefix = other }
      ;(ownerItem ? (ownerItem.proofs ??= []) : (items.foreignProofs ??= [])).push(entry)
    }
  }
  // A section's members are what it contributes; what its prose cites is not.
  for (const item of items) item.cites = item.kind === 'section' ? []
    : citedLabels(text.slice(item.range.start, item.range.end)).filter(c => c.label !== item.label)
  return { target, items, prefixes, foreignProofs: items.foreignProofs || [], skipped }
}

// ---------------------------------------------------------------- the Lean

const DECLARATION = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|partial|nonrec)\s+)*(theorem|lemma|structure|class|inductive|def|abbrev|instance|opaque|axiom)\s+([^\s:({\[⦃]+)/u
const leanKind = keyword => /^(theorem|lemma)$/.test(keyword) ? 'theorem' : /^(structure|class|inductive)$/.test(keyword) ? 'structure' : /^(def|abbrev|opaque)$/.test(keyword) ? 'def' : keyword

/** Top-level declarations of a companion, with the reading block each sits in. */
export function companionDeclarations(content, blocks) {
  const code = maskLeanNonCode(content).split('\n')
  const raw = String(content).split('\n')
  const out = []
  for (let i = 0; i < code.length; i++) {
    const match = DECLARATION.exec(code[i])
    if (!match) continue
    const line = i + 1
    let end = i + 1
    // Only a column-0 `-- ---- \ref{...} ----` starts a new top-level block;
    // indented `-- ---- \ref{...} ----` comments inside a `structure ... where`
    // mark individual fields and must not truncate the structure.
    while (end < code.length && !DECLARATION.test(code[end]) && !/^--\s*-{4,}\s*\\ref\{/.test(raw[end]) && !/^(end|namespace|section|open|variable)\b/.test(code[end])) end++
    // Do not swallow a `/-- ... -/` docstring that belongs to the next declaration.
    if (end < code.length && DECLARATION.test(code[end])) {
      end = Math.max(i + 1, docStart(raw, end + 1) - 1)
    }
    let block = blocks.find(b => b.startLine <= line && b.endLine >= line) || null
    const kind = leanKind(match[1])
    // An indented `-- ---- \ref{...} ----` belonged to a field of an earlier
    // structure; if this structure contains its own inner ref header(s), those
    // own it rather than the earlier structure's trailing field header.
    if (kind === 'structure' && block && raw[block.startLine - 1].search(/\S/) > 0) {
      const inner = blocks.find(b => b.startLine >= line && b.startLine <= end)
      if (inner) block = inner
    }
    // A Prop: a structure or class declared `: Prop`, or a def whose type is
    // Prop or whose body is a proposition. Otherwise it is data the Lean
    // statement is set in.
    const head = code.slice(i, end).join('\n').split(/:=|\bwhere\b/)[0]
    const body = code.slice(i, end).join('\n').split(':=')[1] || ''
    const prop = /:\s*Prop\s*$/.test(head.trim()) || (/^(def|abbrev)$/.test(match[1]) && /^\s*(∀|∃|¬|\()/u.test(body) && !/:\s*(?!Prop)[^:]*$/.test(head.replace(/\([^()]*\)|\{[^{}]*\}|\[[^\[\]]*\]/g, '')))
    const name = match[2].replace(/\.$/, '')
    out.push({ keyword: match[1], kind, name, short: name.split('.').at(-1), line, endLine: end, block, prop })
  }
  return out
}

const TAG = /(?:^|[\s(,;])([A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_.\-]*[A-Za-z0-9_])(?:\s*\(([^)]*)\))?/g
const LEAN_ONLY = /not printed|lean convention|lean wiring|not an assumption/i

/** A structure's fields, each with the paper parts its comment names. */
export function structureFields(content, decl) {
  const lines = String(content).split('\n').slice(decl.line - 1, decl.endLine)
  const code = maskLeanNonCode(lines.join('\n')).split('\n')
  const fields = []
  let started = false
  for (let i = 0; i < lines.length; i++) {
    if (!started) { if (/\bwhere\b/.test(code[i])) started = true; continue }
    const field = /^\s+([^\s:(]+)\s*:/.exec(code[i])
    if (field && !/^\s*\|/.test(code[i])) fields.push({ name: field[1], line: decl.line + i, lines: [lines[i]] })
    else if (fields.length && /^\s/.test(code[i])) fields.at(-1).lines.push(lines[i])
  }
  return fields.map(field => {
    const comment = field.lines.map(line => /--(.*)$/.exec(line)?.[1] || '').join(' ')
    const tags = [...comment.matchAll(TAG)].map(m => ({ label: m[1], part: m[2]?.trim() || null }))
      .filter(tag => !/^https?:/.test(tag.label))
    return { name: field.name, line: field.line, text: field.lines.join('\n'), comment: comment.trim(), tags, leanOnly: LEAN_ONLY.test(comment) && !tags.length }
  })
}

// ---------------------------------------------------------------- the walk

const ROOT_KINDS = new Set(['claim'])
// The identifier heading a binder's type `(h : T …)` / `(h : ∀ …, T …)` or an
// implication premise `… → T …` / `… → (T …)`.
const BINDER_HEAD = /\(\s*(?:[^\s:()]+\s+)*[^\s:()]+\s*:\s*(?:∀[^,]*,\s*)?\(*\s*([A-Za-z_][A-Za-z0-9_'.₀-₉]*)/gmu
const PREMISE_HEAD = /(?:→\s*|,\s*|^\s*)\(*\s*([A-Za-z_][A-Za-z0-9_'.₀-₉]*)/gmu
const SECTION_MEMBERS = new Set(['assumption', 'definition'])

/**
 * @param targets [{ target, root, read, theoremMap, body }] — the body target first.
 * @param companions [{ file, content }] — Lean files under checks/.
 * @param records Map(companion path → check record text).
 */
export function paperLeanCorrespondence({ targets, companions, records = new Map() }) {
  const scanned = targets.map(paperItems)
  const key = item => `${item.target}\u0000${item.label}`
  const byTarget = new Map(scanned.map(s => [s.target, s]))
  const defined = new Map()
  for (const s of scanned) for (const item of s.items) {
    if (!defined.has(item.label)) defined.set(item.label, [])
    defined.get(item.label).push(item)
  }
  // A label as one target writes it: its own, or another document's through
  // that document's \externaldocument prefix.
  const resolve = (fromTarget, label) => {
    const own = byTarget.get(fromTarget)
    const local = own?.items.find(item => item.label === label)
    if (local) return local
    for (const [prefix, other] of own?.prefixes || []) {
      if (label.startsWith(prefix)) return byTarget.get(other)?.items.find(item => item.label === label.slice(prefix.length)) || null
    }
    return null
  }
  // A companion header or field tag names a label of the project: `t/label`
  // chooses a target; a bare label must be defined by one target only.
  const resolveWritten = written => {
    const slash = written.indexOf('/')
    if (slash > 0 && byTarget.has(written.slice(0, slash))) {
      const found = byTarget.get(written.slice(0, slash)).items.find(item => item.label === written.slice(slash + 1))
      if (found) return found
    }
    const found = defined.get(written) || []
    return found.length === 1 ? found[0] : null
  }
  const expand = (fromTarget, cite) => {
    if (cite.label) {
      const item = resolve(fromTarget, cite.label)
      return item ? [item] : []
    }
    const a = resolve(fromTarget, cite.from), b = resolve(fromTarget, cite.to)
    if (!a || !b || a.target !== b.target) return [a, b].filter(Boolean)
    const list = byTarget.get(a.target).items
    const i = list.indexOf(a), j = list.indexOf(b)
    return list.slice(Math.min(i, j), Math.max(i, j) + 1).filter(item => item.kind === a.kind)
  }

  // Lean: blocks by label, declarations by short name, fields by tag.
  const leanByItem = new Map(), fieldsByItem = new Map(), declarations = []
  for (const companion of companions) {
    const blocks = parseSymbolicBlocks(companion.content).flatMap(readingsInHeader)
    const recordText = records.get(companion.file)
    const parsed = recordText === undefined ? null : parseLeanCheckRecord(recordText)
    const sha256 = digest(companion.content)
    const decls = companionDeclarations(companion.content, blocks)
    for (const decl of decls) declarations.push({ ...decl, path: companion.file, content: companion.content })
    for (const block of blocks) {
      const item = resolveWritten(block.label)
      if (!item) continue
      const inBlock = decls.filter(d => d.block === block)
      const main = inBlock[0] || null
      const lines = companion.content.split('\n')
      const check = main?.kind === 'theorem'
        ? (parsed?.error ? { status: 'check-failed', error: `${leanCheckRecordPath(companion.file)}: ${parsed.error}` }
          : leanCheckStatus({ record: parsed?.record, label: block.label, part: block.part, currentSha256: sha256, declaration: main.name, uses: block.uses }))
        : null
      const entry = { path: companion.file, startLine: block.startLine, endLine: block.endLine, part: block.part || null,
        kind: main?.kind || 'none', name: main?.name || null, declarations: inBlock.map(d => d.name),
        source: lines.slice(block.startLine - 1, block.endLine).join('\n'),
        // The main declaration alone, with the docstring just above it.
        declaration: main ? { line: docStart(lines, main.line), text: lines.slice(docStart(lines, main.line) - 1, main.endLine).join('\n').trimEnd() } : null,
        check,
        fields: inBlock.filter(d => d.kind === 'structure').flatMap(d => structureFields(companion.content, d).map(f => ({ ...f, structure: d.name }))) }
      if (!leanByItem.has(key(item))) leanByItem.set(key(item), [])
      leanByItem.get(key(item)).push(entry)
    }
    for (const decl of decls.filter(d => d.kind === 'structure')) {
      for (const field of structureFields(companion.content, decl)) for (const tag of field.tags) {
        const item = resolveWritten(tag.label)
        if (!item) continue
        if (!fieldsByItem.has(key(item))) fieldsByItem.set(key(item), [])
        const list = fieldsByItem.get(key(item))
        const existing = list.findIndex(e => e.path === companion.file && e.line === field.line && e.structure === decl.name && e.field === field.name)
        const nextEntry = { path: companion.file, line: field.line, structure: decl.name, field: field.name, part: tag.part, text: field.text }
        if (existing >= 0) {
          if (!list[existing].part && nextEntry.part) list[existing] = nextEntry
        } else {
          list.push(nextEntry)
        }
      }
    }
  }
  const declarationByShort = new Map()
  for (const decl of declarations) {
    if (!declarationByShort.has(decl.short)) declarationByShort.set(decl.short, [])
    declarationByShort.get(decl.short).push(decl)
  }

  // What a Lean statement takes: the companion declarations heading its
  // hypotheses (binder types and premises), and the paper-labelled
  // definitions it names anywhere.
  const companionNamed = (name, own) => (declarationByShort.get(name.split('.').at(-1)) || []).filter(d => !own.has(d.name) && d.kind !== 'theorem')
  const leanTakes = (text, own) => {
    const code = maskLeanNonCode(text || '')
    const heads = new Set([...code.matchAll(BINDER_HEAD)].map(m => m[1]))
    for (const m of code.matchAll(PREMISE_HEAD)) {
      if (code.indexOf('→', m.index + m[0].length) !== -1) heads.add(m[1])
    }
    const hypotheses = [...heads].flatMap(name => companionNamed(name, own))
    const named = new Set([...code.matchAll(/[A-Za-z_][A-Za-z0-9_'.₀-₉]*/gu)].map(m => m[0]))
    const definitions = [...named].flatMap(name => companionNamed(name, own).filter(d => d.block))
    return { hypotheses, definitions }
  }

  const pairing = (item, lean, fields) => {
    const want = item.kind === 'claim' ? 'theorem' : item.kind === 'section' ? null : 'definition'
    const matches = lean.filter(b => want === 'theorem' ? b.kind === 'theorem' : (b.kind === 'structure' || b.kind === 'def'))
    if (want === null) return lean.length ? 'paired' : 'none'
    if (matches.length) return 'paired'
    if (lean.some(b => b.kind !== 'none')) return 'kind-mismatch'
    if (fields.length) return 'fields'
    if (lean.length) return 'empty-header'
    return 'none'
  }

  const rows = []
  const seen = new Map()
  const row = (item, via, depth, parent) => {
    const k = key(item)
    if (seen.has(k)) { rows.push({ key: k, via, depth, parent, repeat: true }); return }
    seen.set(k, rows.length)
    const lean = leanByItem.get(k) || []
    const fields = fieldsByItem.get(k) || []
    const own = new Set(lean.flatMap(b => b.declarations))
    const takes = new Map(), hypotheses = new Map()
    for (const block of lean) {
      if (block.kind !== 'theorem') continue
      const found = leanTakes(block.check?.statement || block.source, own)
      for (const decl of found.hypotheses) { hypotheses.set(decl.name, decl); takes.set(decl.name, decl) }
      for (const decl of found.definitions) takes.set(decl.name, decl)
    }
    // A hypothesis no paper label heads: something Lean takes that the paper
    // does not state as an assumption of this item. Declarations whose own
    // docstring names a resolved paper label (theorem-level bundles) are
    // paper-backed rather than unprinted Lean-only hypotheses.
    const docResolvesLabel = d => {
      const doc = leanDoc(d.content, d.line)
      if (!doc) return false
      return [...doc.matchAll(TAG)].some(m => !/^https?:/.test(m[1]) && !!resolveWritten(m[1]))
    }
    const labelled = name => (declarationByShort.get(name.split('.').at(-1)) || []).some(d => d.block || docResolvesLabel(d))
    const leanOnly = [...hypotheses.values()].filter(d => !d.block && !labelled(d.name) && (d.prop || d.kind === 'structure'))
      .map(d => ({ name: d.name, role: d.prop ? 'hypothesis' : 'setting', path: d.path, line: d.line, doc: leanDoc(d.content, d.line) }))
    const hiddenFields = lean.flatMap(b => b.fields.filter(f => f.leanOnly).map(f => ({ structure: b.name, field: f.name, path: b.path, line: f.line, comment: f.comment })))
    rows.push({ key: k, target: item.target, label: item.label, kind: item.kind, envName: item.envName, number: item.number, title: item.title,
      page: item.page, body: item.body, file: item.file, line: item.line, endLine: item.endLine, via, depth, parent,
      lean: { pairing: pairing(item, lean, fields), blocks: lean, fields, leanOnly, hiddenFields } })
    const next = []
    const add = (target, via) => { if (target && key(target) !== k && !next.some(n => key(n.item) === key(target))) next.push({ item: target, via }) }
    if (item.kind === 'section') {
      for (const member of byTarget.get(item.target).items) {
        if (member.offset > item.range.start && member.offset < item.range.end && SECTION_MEMBERS.has(member.kind)) add(member, 'section')
      }
    }
    for (const cite of item.cites) for (const target of expand(item.target, cite)) add(target, 'statement')
    for (const decl of takes.values()) if (decl.block) add(resolveWritten(decl.block.label), 'lean')
    for (const tag of lean.flatMap(b => b.fields.flatMap(f => f.tags))) add(resolveWritten(tag.label), 'lean')
    const proofs = [...(item.proofs || []), ...scanned.flatMap(s => s.foreignProofs.filter(p => p.owner === item.label && p.ownerPrefix === item.target).map(p => ({ ...p, from: s.target })))]
    for (const proof of proofs) for (const cite of proof.cites) for (const target of expand(proof.from || item.target, cite)) add(target, 'proof')
    for (const child of next) row(child.item, child.via, depth + 1, k)
  }
  const body = scanned[0].items.filter(item => item.body && ROOT_KINDS.has(item.kind))
  for (const item of body) row(item, 'body', 0, null)
  const reached = rows.length
  for (const s of scanned) for (const item of s.items) {
    if (seen.has(key(item))) continue
    if (item.kind === 'claim' || leanByItem.has(key(item))) row(item, 'unreached', 0, null)
  }
  const skipped = scanned.flatMap(s => s.skipped.map(label => `${s.target}:${label}`))
  return { rows, reached, skipped }
}

function leanDoc(content, line) {
  const lines = String(content).split('\n')
  let i = line - 2
  const doc = []
  while (i >= 0 && !/\/--/.test(lines[i])) { doc.unshift(lines[i]); i-- }
  if (i < 0 || line - 2 - i > 40) return null
  doc.unshift(lines[i])
  return doc.join(' ').replace(/\/--|-\//g, '').replace(/\s+/g, ' ').trim() || null
}

// The first line of the docstring directly above a declaration, or the
// declaration's own line.
function docStart(lines, line) {
  let i = line - 2
  if (i < 0 || !/-\/\s*$/.test(lines[i]) && !/^\s*\/--/.test(lines[i])) return line
  while (i >= 0 && !/^\s*\/--/.test(lines[i])) i--
  return i >= 0 && line - 2 - i <= 40 ? i + 1 : line
}

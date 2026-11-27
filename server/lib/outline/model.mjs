// Outline token-model layer: the "tokens, not words" enforcement.
//
// `outline.mjs` owns STRUCTURE (a region -> ordered leaf spans with depth) and
// the clean note render. This module adds the ROUND-TRIP layer on top of those
// same spans so agents can only MOVE (reorder/reparent a token) or INSERT (add a
// [NEW] candidate) — never rewrite a token. Three pieces:
//
//   buildModel(text, structuralLeaves) -> { head, leaves:[{id,level,kind,text,body,joinerAfter}], ... }
//   render(model, entries)             -> reconstructed .tex from a reordered token list (+ inserts)
//   check(model, entries)              -> { violations, moves, inserts, deletes }  (rewrite => violation)
//
// Invariant: head + Σ(text_i + joinerAfter_i) in ORIGINAL order === region
// byte-for-byte. `level`/`body` are display-only; the partition is what round-trips.

const viewText = (s) => s.replace(/\s+/g, ' ').trim()

// ---------- build the frozen-token model from structural offset spans ----------
// `leaves` is the output of outline.mjs `structuralLeaves(text)`:
//   [{ start, end, level, kind, body? }]  — ordered, NON-OVERLAPPING.
// Everything between one leaf's end and the next leaf's start is a verbatim
// joiner; everything before the first leaf is the head. That partition is what
// guarantees exact reconstruction.
export function buildModel(text, leaves) {
  const sorted = [...leaves].sort((a, b) => a.start - b.start)
  const head = sorted.length ? text.slice(0, sorted[0].start) : text
  const out = sorted.map((lf, i) => {
    const next = sorted[i + 1]
    const joinerEnd = next ? next.start : text.length
    const verbatim = text.slice(lf.start, lf.end)
    return {
      id: 'l' + (i + 1),
      level: lf.level ?? (lf.kind === 'label' ? 0 : 1),
      kind: lf.kind,
      text: verbatim,
      body: lf.body ?? viewText(verbatim),
      joinerAfter: text.slice(lf.end, joinerEnd),
      ...(Number.isInteger(lf.sentence) ? { sentence: lf.sentence } : {}),
    }
  })
  return { head, leaves: out }
}

// Sanity check that a model partitions the region exactly. Throw early in dev so
// a structuralLeaves regression (overlapping spans, gaps eaten) can't silently
// corrupt round-trip.
export function assertRoundTrip(model, region) {
  let rebuilt = model.head
  for (const lf of model.leaves) rebuilt += lf.text + lf.joinerAfter
  if (rebuilt !== region) {
    throw new Error('outline model does not round-trip — structuralLeaves spans are not an exact partition')
  }
}

// ---------- the id-tagged outline the agent edits ----------
// `- [l3]   By Lemma 4.2 …`  at indent = level. This is what outline_open returns
// and what outline_apply parses back.
export function emitModelMarkdown(model) {
  const lines = []
  for (const lf of model.leaves) {
    const indent = '  '.repeat(lf.level)
    const tag = lf.kind === 'label' ? '¶ ' : lf.kind === 'display' ? '⟦display⟧ ' : ''
    lines.push(`${indent}- [${lf.id}] ${tag}${lf.body}`)
  }
  return lines.join('\n') + '\n'
}

// ---------- parse the edited id-tagged markdown back into ordered entries ----------
// Each dash item is either an existing token `[lN] shown text` (a MOVE if its
// position changed) or an insert (`[NEW] text`, or a bare dash line) (an INSERT).
export function parseEditedOutline(md) {
  const entries = []
  for (const raw of md.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!/^\s*-\s/.test(line)) continue
    const body = line.replace(/^\s*-\s/, '')
    const idm = body.match(/^\[([A-Za-z0-9]+)\]\s?(.*)$/s)
    if (idm && idm[1].toUpperCase() !== 'NEW') {
      entries.push({ id: idm[1], shownText: viewText(idm[2].replace(/^(¶|⟦display⟧)\s*/, '')) })
    } else {
      const newText = idm ? idm[2] : body
      entries.push({ newText: newText.trim() })
    }
  }
  return entries
}

// ---------- render: reconstruct the .tex from a (possibly reordered) entry list ----------
export function render(model, entries) {
  const byId = Object.fromEntries(model.leaves.map((l) => [l.id, l]))
  let out = model.head
  for (const e of entries) {
    if (e.id && byId[e.id]) {
      const lf = byId[e.id]
      out += lf.text + lf.joinerAfter
    } else if (e.newText !== undefined) {
      out += e.newText + ' '
    }
  }
  return out
}

// ---------- split a bag-of-properties leaf into a starter chain ----------
// The drill's `split` move (punch-list #2): take one fat property-bag atom
// ("p is proper … convexity, lower semicontinuity, strict convexity, and
// coercivity …") and seed an argument-graph from it. This emits the raw
// materials ONLY — the source object plus the UNBOUND list of properties it
// collapses — it does NOT bind properties to arrows. Binding each property to
// the transition it drives is the subject's work, and the thing the drill
// grades; auto-wiring the chain here would defeat the exercise.
//
//   seedChainFromLeaf(model, "l3") -> {
//     sourceLeafIds: ["l3"], sourceText, nodes: [], edges: [],
//     candidateProperties: ["proper","convexity","lower semicontinuity",…]
//   }
//
// Returns a partial chain (chain.mjs shape) the subject fills in via
// chain_open/chain_apply.
const PROPERTY_LEXICON = [
  'lower semicontinuity', 'lower semicontinuous', 'strict convexity', 'strictly convex',
  'total convexity', 'totally convex', 'uniform convexity', 'uniformly convex',
  'coercivity', 'coercive', 'properness', 'proper', 'convexity', 'convex',
  'boundedness', 'bounded', 'closedness', 'closed', 'continuity', 'continuous',
  'completeness', 'complete', 'monotonicity', 'monotone', 'nonnegativity',
  'nonnegative', 'nondecreasing', 'differentiability', 'differentiable', 'smoothness',
  'smooth', 'compactness', 'compact', 'lipschitz', 'measurability', 'measurable',
  'integrability', 'integrable', 'positivity', 'positive', 'finiteness', 'finite',
]
function extractProperties(body) {
  let text = ' ' + viewText(String(body || ''))
    .toLowerCase()
    .replace(/\$[^$]*\$/g, ' ')
    .replace(/[*_`]/g, ' ') + ' '
  const found = []
  // Longest entries first; mask each hit so a shorter contained term
  // ("convex" inside "strict convexity") can't double-count.
  for (const term of [...PROPERTY_LEXICON].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![a-z])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`, 'g')
    const spans = []
    let m
    while ((m = re.exec(text))) spans.push([m.index, m[0].length])
    for (const [i] of spans) found.push({ term, pos: i })
    for (const [i, len] of spans) text = text.slice(0, i) + ' '.repeat(len) + text.slice(i + len)
  }
  // De-dup by term, keep first appearance, return in document order.
  const seen = new Set()
  return found
    .sort((a, b) => a.pos - b.pos)
    .filter((f) => (seen.has(f.term) ? false : seen.add(f.term)))
    .map((f) => f.term)
}
export function seedChainFromLeaf(model, leafId) {
  const leaf = (model?.leaves || []).find((l) => l.id === leafId)
  if (!leaf) throw new Error(`seedChainFromLeaf: no leaf [${leafId}] in model`)
  return {
    sourceLeafIds: [leafId],
    sourceText: viewText(leaf.body),
    nodes: [],
    edges: [],
    candidateProperties: extractProperties(leaf.body),
  }
}

// ---------- one opened token: the only bytes an edit may change ----------
// `check` below keeps every token's words fixed. A person can also OPEN one
// token at a chosen depth (a clause, one equality of a display, or only its
// right-hand side; outline.mjs `displayParts` gives those spans) and change
// that token's text. The gate is the same idea one level down: the opened
// span is the only part allowed to differ, and every byte before and after it
// must be identical to the original.
//
//   openedEdit(original, { start, end }, replacement)
//     -> { text, span:{start,end}, newSpan:{start,end}, before, after }
//   checkOpenedEdit(original, edited, { start, end })
//     -> { violations: [string], newEnd }
export function openedEdit(original, span, replacement) {
  const { start, end } = span || {}
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > original.length) {
    throw new Error(`opened span ${JSON.stringify(span)} is not inside the ${original.length}-character source`)
  }
  if (typeof replacement !== 'string') throw new Error('the opened token\'s new text must be a string')
  // Offsets are UTF-16 code units; a boundary inside a surrogate pair would
  // split an astral character and change bytes outside the opened token.
  for (const at of [start, end]) {
    const hi = original.charCodeAt(at - 1), lo = original.charCodeAt(at)
    if (at > 0 && at < original.length && hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
      throw new Error(`opened span boundary ${at} falls inside a surrogate pair (an astral character); the span must cover whole characters`)
    }
  }
  const text = original.slice(0, start) + replacement + original.slice(end)
  return {
    text,
    span: { start, end },
    newSpan: { start, end: start + replacement.length },
    before: original.slice(start, end),
    after: replacement,
  }
}

export function checkOpenedEdit(original, edited, span) {
  const { start, end } = span
  const violations = []
  const suffixLen = original.length - end
  if (edited.slice(0, start) !== original.slice(0, start)) {
    let i = 0
    while (i < start && edited[i] === original[i]) i++
    violations.push(`bytes before the opened token changed (first difference at offset ${i}); only the opened token may change`)
  }
  if (edited.length < start + suffixLen || edited.slice(edited.length - suffixLen) !== original.slice(end)) {
    violations.push(`bytes after the opened token changed (the ${suffixLen} characters after offset ${end} are not identical); only the opened token may change`)
  }
  return { violations, newEnd: edited.length - suffixLen }
}

// ---------- check: classify the edit, reject any rewritten token ----------
// The single gate behind "tokens, not words": if a token's shown text differs
// from its verbatim source, that's a TEXT REWRITTEN violation and the apply is
// rejected. Moves (order changes), inserts ([NEW]), and deletes are reported but
// allowed — they're structural, not rewrites.
export function check(model, entries) {
  const byId = Object.fromEntries(model.leaves.map((l) => [l.id, l]))
  const origOrder = model.leaves.map((l) => l.id)
  const editedIds = entries.filter((e) => e.id).map((e) => e.id)
  const violations = [], moves = [], inserts = [], deletes = []

  for (const e of entries) {
    if (e.id) {
      const lf = byId[e.id]
      if (!lf) { violations.push(`unknown token id [${e.id}]`); continue }
      // The agent edits against `body` (the rendered/displayed text shown in the
      // outline), so validate against `body` — NOT the verbatim `text`, which
      // differs whenever a token has \ref/\textbf/$$/\label etc. `render` still
      // reconstructs from the verbatim `text` (by id), so prose is preserved no
      // matter what; `check` only guards that the agent didn't alter the words.
      if (e.shownText !== viewText(lf.body)) {
        violations.push(
          `token [${e.id}] TEXT REWRITTEN — agents may only move tokens, not edit them` +
          `\n      was:  "${viewText(lf.body)}"` +
          `\n      now:  "${e.shownText}"`
        )
      }
    } else if (e.newText !== undefined) {
      inserts.push(e.newText)
    }
  }
  for (const id of origOrder) if (!editedIds.includes(id)) deletes.push(id)

  const keptInOrder = origOrder.filter((id) => editedIds.includes(id))
  if (JSON.stringify(editedIds) !== JSON.stringify(keptInOrder)) moves.push('token order changed')

  return { violations, moves, inserts, deletes }
}

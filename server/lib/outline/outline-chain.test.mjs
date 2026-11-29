// Chosen depth on the design's passage: a display row's whole equality chain,
// one link's summands, the label and closing punctuation outside every opened
// span, and the prose levels above the clause (paragraph, sentence).
import assert from 'node:assert/strict'
import test from 'node:test'
import { displayParts, summandSpans, structuralLeaves, proseParts, regionFromSpan } from './outline.mjs'
import { buildModel, openedEdit, checkOpenedEdit } from './model.mjs'
import { CHOSEN_DEPTH_PAPER, CHAIN, PASSAGE_PARAGRAPH_1, PASSAGE_PARAGRAPH_2, PASSAGE_SPAN } from './chosen-depth-paper.fixture.mjs'

const SRC = CHOSEN_DEPTH_PAPER['main.tex']
const EQ_START = SRC.indexOf('\\begin{equation}')
const EQ_END = SRC.indexOf('\\end{equation}') + '\\end{equation}'.length
const slice = (s) => SRC.slice(s.start, s.end)
const row = () => displayParts(SRC, EQ_START, EQ_END).rows[0]

test('every top-level relation splits the row: A = B = C = D = E has five links and four relations', () => {
  const r = row()
  assert.deepEqual(r.links.map(slice), CHAIN)
  assert.deepEqual(r.relations.map(x => x.text), ['=', '=', '=', '='])
  // At a glance the chain is its first and last link.
  assert.equal(slice(r.links[0]), '\\mathbb{E}[\\hat f(x)] - f(x)')
  assert.equal(slice(r.links.at(-1)), 'O(h^2)')
  // The first-relation view is kept: lhs is the first link, rhs everything after the first relation.
  assert.equal(slice(r.lhs), CHAIN[0])
  assert.equal(slice(r.rhs), CHAIN.slice(1).join(' = '))
})

test('a leading \\label is outside the left side and the row content; the label is still the row\'s', () => {
  const r = row()
  assert.equal(r.label.key, 'eq:bias')
  assert.equal(slice(r.label), '\\label{eq:bias}')
  for (const span of [r.lhs, r.content, ...r.links]) {
    assert.ok(span.start >= r.label.end || span.end <= r.label.start, `${JSON.stringify(slice(span))} overlaps the label`)
  }
  assert.ok(!slice(r.content).includes('\\label'))
})

test('the closing full stop is a joiner: outside the last link, the right side and the row content', () => {
  const r = row()
  assert.deepEqual({ text: r.punct.text, at: SRC[r.punct.start] }, { text: '.', at: '.' })
  assert.equal(slice(r.links.at(-1)), 'O(h^2)')
  assert.ok(!slice(r.rhs).endsWith('.'))
  assert.ok(!slice(r.content).endsWith('.'))
  // A thin space `\,` before the end is spacing, not punctuation.
  const t = '\\[ a = b\\, \\]'
  assert.equal(displayParts(t, 0, t.length).rows[0].punct, null)
})

test('one link splits into its summands at top-level binary + and -; signs inside groups, and unary signs, do not split', () => {
  const r = row()
  const terms = (k) => summandSpans(SRC, r.links[k].start, r.links[k].end).map(slice)
  assert.deepEqual(terms(2), ["h f'(x)\\int uK(u)\\,du", "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du", 'o(h^2)'])
  assert.deepEqual(terms(0), ['\\mathbb{E}[\\hat f(x)]', 'f(x)'])
  // The + and - inside ( ) and \{ \} belong to the one term.
  assert.deepEqual(terms(1), [CHAIN[1]])
  for (const [t, want] of [['-a + b', ['-a', 'b']], ['a^{-1} - b', ['a^{-1}', 'b']], ['a \\cdot -b', ['a \\cdot -b']], ['\\left( a + b \\right) - c', ['\\left( a + b \\right)', 'c']], ['[0, 1) + x', ['[0, 1)', 'x']]]) {
    assert.deepEqual(summandSpans(t, 0, t.length).map(s => t.slice(s.start, s.end)), want, t)
  }
})

test('a sized delimiter is consumed with its command: \\left< ... \\right> is not a relation, in any link', () => {
  const t = '\\[ h \\coloneqq \\left< u, v \\right> = w \\]'
  const r = displayParts(t, 0, t.length).rows[0]
  assert.deepEqual(r.relations.map(x => x.text), ['\\coloneqq', '='])
  assert.deepEqual(r.links.map(s => t.slice(s.start, s.end)), ['h', '\\left< u, v \\right>', 'w'])
})

test('opening one link or one summand changes only its bytes: the label, the relations, the full stop and every other byte stay identical', () => {
  const r = row()
  const term = summandSpans(SRC, r.links[2].start, r.links[2].end)[1]
  for (const [span, replacement] of [[r.links[3], '\\tfrac{h^2}{2}\\mu_2(K) f\'\'(x)'], [term, '\\tfrac{h^2}{2} f\'\'(x)\\,\\mu_2(K)'], [r.links[0], 'b(x)']]) {
    const ed = openedEdit(SRC, span, replacement)
    assert.deepEqual(checkOpenedEdit(SRC, ed.text, span).violations, [])
    assert.equal(ed.text.slice(0, span.start), SRC.slice(0, span.start))
    assert.equal(ed.text.slice(ed.newSpan.end), SRC.slice(span.end))
    assert.ok(ed.text.includes('\\begin{equation}\\label{eq:bias}\n'), 'the label is byte-identical')
    assert.ok(ed.text.includes(' = O(h^2).\n'), 'the closing relation and full stop are byte-identical')
    assert.equal(openedEdit(ed.text, ed.newSpan, ed.before).text, SRC, 'undo restores the exact bytes')
  }
})

test('prose levels: the passage is two paragraphs; the first has two sentences, the second one; each sentence has its clauses', () => {
  // The region "Extract to outline" sends: the passage, as the reader selected it.
  const { startLine, startCol, endLine, endCol } = PASSAGE_SPAN
  const region = regionFromSpan(SRC, startLine, startCol, endLine, endCol)
  const model = buildModel(region, structuralLeaves(region))
  let at = model.head.length
  const leaves = model.leaves.map(l => { const o = { ...l, start: at, end: at + l.text.length }; at += l.text.length + l.joinerAfter.length; return o })
  const paragraphs = proseParts(region, leaves)
  assert.deepEqual(paragraphs.map(p => region.slice(p.start, p.end)), [PASSAGE_PARAGRAPH_1, PASSAGE_PARAGRAPH_2])
  const [p1, p2] = paragraphs
  assert.deepEqual(p1.sentences.map(s => region.slice(s.start, s.end)), [
    'We bound the bias of the local estimator before turning to its variance.',
    'Because the kernel is symmetric and the design density is smooth, the first-order term vanishes, and the leading bias is quadratic in the bandwidth.',
  ])
  assert.deepEqual(p2.sentences.map(s => region.slice(s.start, s.end)), [PASSAGE_PARAGRAPH_2])
  assert.ok(p1.sentences[1].clauses.length > 1 && p2.sentences[0].clauses.length > 1, 'the long sentences have several clauses')
  // The display is not inside either paragraph.
  assert.ok(p2.end <= region.indexOf('\\begin{equation}'))
  // A model written before sentences were recorded has no prose levels rather than wrong ones.
  assert.deepEqual(proseParts(region, leaves.map(({ sentence, ...l }) => l)), [])
})

test('"Let X be Y and let Z denote W" is two clauses, not four: a complement does not strand the verb that takes it', () => {
  // Split at each complement, this read "Let" | "$Y_1$, $Y_0$ be potential
  // outcomes and" | "let" | "$D ...$ denote a binary treatment.", the same with
  // plain names for the math, so the math was never the cause.
  for (const [text, clauses] of [
    ['Let $Y_1$, $Y_0$ be potential outcomes and let $D \\in \\{0,1\\}$ denote a binary treatment.',
      ['Let $Y_1$, $Y_0$ be potential outcomes', 'and let $D \\in \\{0,1\\}$ denote a binary treatment.']],
    ['Let Alice, Bob be potential outcomes and let Carol denote a binary treatment.',
      ['Let Alice, Bob be potential outcomes', 'and let Carol denote a binary treatment.']],
  ]) {
    const got = structuralLeaves(text).filter(l => l.kind === 'clause').map(l => text.slice(l.start, l.end))
    assert.deepEqual(got, clauses)
  }
})

test('a blank line ends a paragraph: no clause crosses one, and the prose levels see each paragraph', () => {
  // The top of a paper, extracted with its preamble. spaCy ran sentences over
  // the blank lines, so one clause went from \documentclass into the
  // introduction and the depth view showed one paragraph for all of it.
  const region = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath}',
    '\\begin{document}',
    '\\maketitle',
    '',
    '\\section{Introduction}',
    '',
    'The introduction still needs an example. A comparison with earlier work is missing.',
    '',
    '\\section{Model}',
    '',
    'Let $Y_1$, $Y_0$ be potential outcomes and let $D$ denote a binary treatment. The researcher observes covariates $X$.',
    '',
  ].join('\n')
  const leaves0 = structuralLeaves(region)
  for (const l of leaves0.filter(l => l.kind === 'clause')) {
    assert.doesNotMatch(region.slice(l.start, l.end), /\n[ \t]*\n/, 'a clause crosses a blank line')
  }
  const model = buildModel(region, leaves0)
  let at = model.head.length
  const leaves = model.leaves.map(l => { const o = { ...l, start: at, end: at + l.text.length }; at += l.text.length + l.joinerAfter.length; return o })
  const paragraphs = proseParts(region, leaves).map(p => region.slice(p.start, p.end))
  assert.ok(paragraphs.includes('The introduction still needs an example. A comparison with earlier work is missing.'), JSON.stringify(paragraphs))
  assert.ok(paragraphs.includes('Let $Y_1$, $Y_0$ be potential outcomes and let $D$ denote a binary treatment. The researcher observes covariates $X$.'), JSON.stringify(paragraphs))
})

// Paper rater against the paper corpus.
//
// Every fixture under test/fixtures/paper-rater/ is a minimal phrase. A
// before/after is corpus evidence only when Skip's own words object to (or
// accept) that exact text while his viewing header shows the build that holds
// it; fixtures.json records the chat ids. Where no such text exists the
// fixture is a synthetic minimal unit and fixtures.json says
// "no qualifying corpus fixture".
//
// Counterfactual: PAPER_RATER_DISABLE=<rule-id>[,<rule-id>] runs the same tests
// with those rules removed from the rater. Each rule's "fires on its before"
// test must then fail; that is the check that the test measures the rule.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { RULES, RULE_IDS, splitUnits, rateDocument, parseBuildLog } from './paper-rater.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/paper-rater/fixtures.json'), 'utf8'))
const DISABLED = (process.env.PAPER_RATER_DISABLE || '').split(',').map(s => s.trim()).filter(Boolean)
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')
const FILE = 'paper.tex'

function rate(fixture, extra = {}) {
  return rateDocument({
    files: [{ file: FILE, text: read(fixture.path) }],
    ...extra,
    options: { disabledRules: DISABLED, ...(extra.options || {}) },
  })
}
const all = (result) => [...result.forbidden, ...result.discouraged]
const ofRule = (result, rule) => all(result).filter(f => f.rule === rule)

test('every mechanical rule has a before/after fixture, each cited or marked synthetic', () => {
  const covered = new Set(FIXTURES.rules.map(r => r.rule))
  for (const rule of RULES) assert.ok(covered.has(rule.id), `rule ${rule.id} has no fixture`)
  for (const f of FIXTURES.rules) {
    assert.ok(RULE_IDS.includes(f.rule), `${f.rule} is a rule`)
    const rule = RULES.find(r => r.id === f.rule)
    for (const side of ['before', 'after']) {
      const fx = f[side]
      if (fx.synthetic) {
        assert.equal(fx.synthetic, 'no qualifying corpus fixture', `${f.rule} ${side}`)
        assert.match(read(fx.path).split('\n')[0], /synthetic minimal unit; no qualifying corpus fixture/, `${f.rule} ${side}: the file says it is synthetic`)
        continue
      }
      assert.ok(fx.chat.length && fx.chat.every(id => /^chat#\d+$/.test(id)), `${f.rule} ${side}: chat ids`)
      for (const id of fx.chat) assert.ok(read(fx.path).split('\n')[0].includes(id), `${f.rule} ${side}: the file cites ${id}`)
      if (side === 'before') for (const id of fx.chat) assert.ok(rule.source.split(', ').includes(id), `${f.rule}: the rule names the correction its fixture quotes (${id})`)
    }
  }
})

// Befores that a later narrowing of the rule's scope put out of reach. The
// fixture stays as recorded; the rule must now be silent on it, and an inline
// synthetic phrase stands in for it where a test needs a finding to read.
const BEFORE_OUT_OF_SCOPE = {
  // R2 reads reference parentheticals only: "REFERENCES IN PARENTHESIS is
  // about REFERENCES not all parenthetical statements" (Skip, relayed in the
  // R2 brief). This before opens with "stated", so it is an aside.
  'parenthetical-more-than-ref': '(Corollary~\\ref{a} in symmetrized form and Lemma~\\ref{b} in full)',
}
const rateBefore = (f) => BEFORE_OUT_OF_SCOPE[f.rule] ? rateText(BEFORE_OUT_OF_SCOPE[f.rule]) : rate(f.before)

for (const f of FIXTURES.rules) {
  if (BEFORE_OUT_OF_SCOPE[f.rule]) {
    test(`${f.rule} is silent on its before, now out of its scope (${f.before.chat[0]})`, () => {
      assert.deepEqual(ofRule(rate(f.before), f.rule).map(h => `${h.line}: ${h.match}`), [])
    })
    test(`${f.rule} fires on the in-scope phrase that stands in for its before`, () => {
      assert.ok(ofRule(rateBefore(f), f.rule).length > 0, `${f.rule} found nothing in ${BEFORE_OUT_OF_SCOPE[f.rule]}`)
    })
  } else test(`${f.rule} fires on its before (${f.before.chat ? f.before.chat[0] : 'synthetic'})`, () => {
    const hits = ofRule(rate(f.before), f.rule)
    assert.ok(hits.length > 0, `${f.rule} found nothing in ${f.before.path}`)
  })
  test(`${f.rule} is silent on its after (${f.after.chat ? f.after.chat[0] : 'synthetic'})`, () => {
    const hits = ofRule(rate(f.after), f.rule)
    assert.deepEqual(hits.map(h => `${h.line}: ${h.match}`), [])
  })
}

// What each rule found, so a rule that fires for the wrong reason fails.
const EXPECTED_MATCH = {
  'gloss-in-statement': [/for which/, /It asks/, /, which is/],
  'comma-for-that-is': [/vanishes, \$\\bar\\pi \\to 0\$/],
  'described-subset-of-assumption': [/the positive-part conditions of Assumptions/],
  'parenthetical-more-than-ref': [/in symmetrized form/],
  'nested-parenthetical': [/two analogs of the design conditions/],
  'defined-above': [/defined above/],
  'then-in-assumption': [/Then/],
  'summary-under-lead-in': [/\\paragraph\{Summary/],
  'undefined-symbol-in-statement': [/\\tau/],
  'subscript-collides-with-unit-index': [/\\Delta_\{?0/],
  'empirical-without-hat': [/G=\\Pn XX\^\\top/],
}
for (const f of FIXTURES.rules) {
  test(`${f.rule} reports the corrected words`, () => {
    const hits = ofRule(rateBefore(f), f.rule)
    for (const re of EXPECTED_MATCH[f.rule]) {
      assert.ok(hits.some(h => re.test(h.match) || re.test(h.quote) || re.test(h.symbol || '')), `${f.rule}: no finding matches ${re} in ${JSON.stringify(hits.map(h => h.match))}`)
    }
  })
}

test('the splitter types the units these rules read', () => {
  const byRule = Object.fromEntries(FIXTURES.rules.map(f => [f.rule, f]))
  const types = (f) => splitUnits(read(f.path), { file: FILE }).map(u => u.type)
  assert.ok(types(byRule['gloss-in-statement'].before).includes('statement'))
  assert.ok(types(byRule['then-in-assumption'].before).includes('assumption'))
  assert.ok(types(byRule['summary-under-lead-in'].before).filter(t => t === 'section-opening').length >= 2)
  assert.ok(splitUnits('Text\n\\[\nx=1\n\\]\n', { file: FILE }).some(u => u.type === 'display'))
  const proof = splitUnits('\\begin{proof}\n\\textbf{Step 1.} One.\n\n\\textbf{Step 2.} Two.\n\\end{proof}\n', { file: 'p.tex' })
  assert.deepEqual(proof.map(u => u.type), ['proof', 'proof-step', 'proof-step'])
  const remark = splitUnits('\\begin{remark}x\\end{remark}\n\\begin{definition}y\\end{definition}\n', { file: 'r.tex' })
  assert.deepEqual(remark.map(u => u.type), ['remark', 'definition'])
  const statement = splitUnits(read(byRule['gloss-in-statement'].before.path), { file: 'x.tex' }).find(u => u.type === 'statement')
  assert.equal(statement.label, 'prop:gloss')
  assert.equal(statement.startLine, 2) // one provenance comment line precedes it
})

test('a recorded exception suppresses that rule on that unit only', () => {
  const f = FIXTURES.rules.find(r => r.rule === 'gloss-in-statement')
  const result = rate(f.before, { exceptions: [{ unit: 'prop:gloss', rule: 'gloss-in-statement', reason: 'fixture: exception path' }] })
  assert.equal(ofRule(result, 'gloss-in-statement').length, 0)
  assert.ok(result.excepted.some(e => e.rule === 'gloss-in-statement' && e.exception.reason === 'fixture: exception path'))
  const otherRule = rate(f.before, { exceptions: [{ unit: 'prop:gloss', rule: 'comma-for-that-is', reason: 'fixture: another rule' }] })
  assert.ok(ofRule(otherRule, 'gloss-in-statement').length > 0, 'an exception for another rule does not suppress this one')
  assert.throws(() => rate(f.before, { exceptions: [{ unit: 'prop:gloss', rule: 'gloss-in-statement' }] }), /reason/)
  assert.throws(() => rate(f.before, { exceptions: [{ unit: 'prop:gloss', rule: 'no-such-rule', reason: 'x' }] }), /unknown rule/)
})

test('findings are limited to the units that changed since the previous revision', () => {
  // Two consecutive revisions: the lemma's opening was rewritten (chat#10668514);
  // the assumption, which cites "the positive-part conditions of Assumptions",
  // did not change.
  const { previous: prev, current } = FIXTURES.scope
  const files = [{ file: FILE, text: read(current.path) }]
  const previous = [{ file: FILE, text: read(prev.path) }]
  const scoped = rateDocument({ files, previous, options: { disabledRules: DISABLED } })
  const unscoped = rateDocument({ files, options: { disabledRules: DISABLED } })
  const unchanged = `${FILE}#assum:fcs`
  assert.ok(!scoped.changedUnits.includes(unchanged), 'the assumption block is unchanged between the builds')
  assert.ok(scoped.changedUnits.includes(`${FILE}#lem:fcs-duembgen`), 'the rewritten lemma is a changed unit')
  if (!DISABLED.includes('described-subset-of-assumption')) {
    assert.ok(all(unscoped).some(f => f.unit === unchanged), 'unscoped, the unchanged block has a finding')
  }
  assert.ok(!all(scoped).some(f => f.unit === unchanged), 'scoped to changes, it does not')
  assert.ok(scoped.changedUnits.length < scoped.units)
})

test('a change to locked text is reported as such', () => {
  const lk = FIXTURES.lock
  const lockedUnits = splitUnits(read(lk.locked.path), { file: FILE }).filter(u => !u.parent)
  const locks = lockedUnits.map(u => ({ unit: u.id, hash: u.hash, by: 'skip', at: 'chat#10670864' }))
  const result = rateDocument({ files: [{ file: FILE, text: read(lk.changed.path) }], locks, options: { disabledRules: DISABLED } })
  const flagged = result.forbidden.filter(f => f.rule === 'locked-text-changed')
  assert.ok(flagged.length > 0, 'locked text changed between the two builds')
  assert.ok(flagged.length < locks.length, 'unchanged locked units are not flagged')
  assert.ok(flagged.every(f => /locked text (changed|removed)/.test(f.message)))
  // The same lock against its own build reports nothing.
  const same = rateDocument({ files: [{ file: FILE, text: read(lk.locked.path) }], locks, options: { disabledRules: DISABLED } })
  assert.equal(same.forbidden.filter(f => f.rule === 'locked-text-changed').length, 0)
})

test('build log: undefined references and overfull boxes, mapped to units', () => {
  // Standard LaTeX log lines; the overfull value is one reported in
  // chat#10671559 (2.15pt at lines 56-57).
  const log = [
    '(./sections/appendix.tex',
    'Overfull \\hbox (2.15pt too wide) in paragraph at lines 56--57',
    'LaTeX Warning: Reference `eq:fcs-comparison\' on page 152 undefined on input line 6.',
    'Underfull \\hbox (badness 10000) in paragraph at lines 60--61',
  ].join('\n')
  const parsed = parseBuildLog(log, { disabledRules: DISABLED })
  assert.ok(parsed.some(p => p.rule === 'build-undefined-reference' && p.line === 6), 'undefined reference reported')
  assert.ok(parsed.some(p => p.rule === 'build-overfull-box' && p.line === 56 && p.file === 'sections/appendix.tex'), 'overfull box reported')
  assert.ok(!parsed.some(p => /Underfull/.test(p.quote)))
})

// ---------------------------------------------------------------------------
// The forbidden/discouraged split (paper-guidance-opus, chat#10683688) and the
// scope limits it sets. Inline sources are synthetic minimal units.

const rateText = (text) => rateDocument({ files: [{ file: FILE, text }], options: { disabledRules: DISABLED } })

test('each rule has the severity of the split', () => {
  const SPLIT = {
    'gloss-in-statement': 'forbidden', // R1
    'parenthetical-more-than-ref': 'forbidden', // R2
    'nested-parenthetical': 'forbidden', // R3
    'defined-above': 'forbidden', // R4
    'then-in-assumption': 'discouraged', // R5
    'described-subset-of-assumption': 'forbidden', // R6
    'summary-under-lead-in': 'forbidden', // R7
    // not listed as forbidden by paper-guidance-opus
    'comma-for-that-is': 'discouraged',
    'undefined-symbol-in-statement': 'discouraged',
    'subscript-collides-with-unit-index': 'discouraged',
    'empirical-without-hat': 'discouraged',
  }
  assert.deepEqual(Object.fromEntries(RULES.map(r => [r.id, r.severity])), SPLIT)
  for (const f of FIXTURES.rules) {
    if (DISABLED.includes(f.rule)) continue
    const result = rateBefore(f)
    const bucket = SPLIT[f.rule] === 'forbidden' ? result.forbidden : result.discouraged
    assert.ok(bucket.some(h => h.rule === f.rule), `${f.rule} is reported as ${SPLIT[f.rule]}`)
  }
})

test('R1 reads statements only: "for which" fires in a proposition and not in a paragraph', () => {
  const sentence = 'The bias is negligible, for which a rate condition holds.'
  assert.equal(ofRule(rateText(`\\begin{prop}\n${sentence}\n\\end{prop}\n`), 'gloss-in-statement').length, 1)
  assert.deepEqual(ofRule(rateText(`\\section{S}\n\n${sentence}\n`), 'gloss-in-statement'), [])
  assert.deepEqual(ofRule(rateText(`\\section{S}\n\nText.\n\\begin{prop}\nIf $A$, then $B$.\n\\end{prop}\n\n${sentence}\n`), 'gloss-in-statement'), [])
})

test('R1 flags a closing summary sentence inside a statement', () => {
  const text = [
    '\\begin{prop}',
    'If $A$ holds, then $B$ holds.',
    'Under the conditions of both parts, permutation intervals are exact when the association vanishes.',
    '\\end{prop}',
    '\\begin{lemma}',
    'If $A$ holds, then $C$ holds. In particular, the interval is conservative.',
    '\\end{lemma}',
  ].join('\n')
  const hits = ofRule(rateText(text), 'gloss-in-statement')
  assert.ok(hits.some(h => /Under the conditions of both parts/.test(h.match)), `closing summary flagged: ${JSON.stringify(hits.map(h => h.match))}`)
  assert.ok(hits.some(h => /In particular/.test(h.match)), 'headline consequence flagged')
})

test('R1 tells the writer to move the words into a sentence or two of ordinary prose right after the statement, not into a remark', () => {
  const [h] = ofRule(rate(FIXTURES.rules.find(r => r.rule === 'gloss-in-statement').before), 'gloss-in-statement')
  assert.ok(h, 'R1 has a finding to read')
  assert.match(h.message, /a sentence or two of ordinary prose right after it/)
  assert.doesNotMatch(h.message, /remark/i)
})

test('no finding tells the writer to add an environment', () => {
  const ENV_SUGGESTION = /\bremarks?\b|\bdiscussion\b|\benvironment\b|\bblock\b|\\(?:paragraph|begin)\b/i
  const messages = new Map()
  for (const f of FIXTURES.rules) for (const h of all(rateBefore(f))) messages.set(h.rule, [...(messages.get(h.rule) || []), h.message])
  const lk = FIXTURES.lock
  const locks = splitUnits(read(lk.locked.path), { file: FILE }).filter(u => !u.parent).map(u => ({ unit: u.id, hash: u.hash }))
  for (const h of rateDocument({ files: [{ file: FILE, text: read(lk.changed.path) }], locks, options: { disabledRules: DISABLED } }).forbidden) {
    messages.set(h.rule, [...(messages.get(h.rule) || []), h.message])
  }
  const log = 'Overfull \\hbox (2.15pt too wide) in paragraph at lines 56--57\nLaTeX Warning: Reference `a\' on page 1 undefined on input line 6.'
  for (const h of parseBuildLog(log, { disabledRules: DISABLED })) messages.set(h.rule, [...(messages.get(h.rule) || []), h.message])
  for (const id of RULE_IDS) {
    if (DISABLED.includes(id)) continue
    assert.ok(messages.has(id), `${id} produced a finding to read`)
    for (const m of messages.get(id)) assert.doesNotMatch(m, ENV_SUGGESTION, `${id}: ${m}`)
  }
})

test('R2 allows the reference words', () => {
  const text = [
    '(see Lemma~\\ref{a} below)',
    '(cf.\\ Section~\\ref{b} of the supplementary Appendix~\\ref{c})',
    '(e.g., Equation~\\ref{d} or Step~\\ref{e} in Chapter~\\ref{f} above)',
    '(Assumption~\\ref{g}, Condition~\\ref{h}, Example~\\ref{i}, Figure~\\ref{j} and Table~\\ref{k})',
    '(Definition~\\ref{l}, Remark~\\ref{m}, Corollary~\\ref{n}, Proposition~\\ref{o}, Theorem~\\ref{p}, Part~\\ref{q}, Item~\\ref{r})',
  ].join('\n\n')
  assert.deepEqual(ofRule(rateText(text), 'parenthetical-more-than-ref').map(h => h.match), [])
  assert.equal(ofRule(rateText('(Lemma~\\ref{a} for the details)'), 'parenthetical-more-than-ref').length, 1, 'a word outside the list fires')
})

test('R3 is silent on a pure reference list and fires on an aside', () => {
  // the reference implementation's exclusions, and the item-label case that was a false positive
  const text = [
    '(Assumption~\\ref{a}(b), Assumption~\\ref{b}(a))',
    '(Assumption~\\ref{c}(a))',
    '(Assumptions~\\ref{c}(c)--(d))',
  ].join('\n\n')
  assert.deepEqual(ofRule(rateText(text), 'nested-parenthetical').map(h => h.match), [])
  assert.equal(ofRule(rateText('(two analogs, corresponding to Assumption~\\ref{c}(a) and~(c))'), 'nested-parenthetical').length, 1)
})

test('R7 counts the words of prose before the Summary heading', () => {
  // opens with the Summary heading; the label line is not prose
  assert.deepEqual(ofRule(rateText('\\section{S}\n\\label{sec:s}\n\n\\paragraph{Summary.}\nText.\n'), 'summary-under-lead-in'), [])
  assert.deepEqual(ofRule(rateText('\\section{S}\n\none two three four five six seven eight.\n\n\\paragraph{Summary.}\nText.\n'), 'summary-under-lead-in'), [])
  assert.equal(ofRule(rateText('\\section{S}\n\none two three four five six seven eight nine.\n\n\\paragraph{Summary.}\nText.\n'), 'summary-under-lead-in').length, 1)
})

// R2 reads reference parentheticals only (Skip: "REFERENCES IN PARENTHESIS is
// about REFERENCES not all parenthetical statements"). Inline sources are
// synthetic minimal phrases.
const R2 = 'parenthetical-more-than-ref'

test('R2 is silent on an explanatory aside that merely contains a reference', () => {
  for (const aside of [
    'We bound it (as in \\ref{a}).',
    'We bound it (via \\ref{a}).',
    'We bound it (i.e., to solve \\ref{a}).',
    'We bound it (in the sense of Section~\\ref{a}).',
  ]) assert.deepEqual(ofRule(rateText(aside), R2).map(h => h.match), [], aside)
})

test('R2 fires on a reference parenthetical that carries extra words', () => {
  for (const ref of [
    'We bound it (Lemma~\\ref{a} with the constant doubled).',
    'We bound it (\\ref{a} with the constant doubled).',
    'We bound it (\\eqref{a} with the constant doubled).',
  ]) assert.equal(ofRule(rateText(ref), R2).length, 1, ref)
})

test('R2 counts Example as a reference word', () => {
  assert.equal(ofRule(rateText('We bound it (Example~\\ref{a} with the constant doubled).'), R2).length, 1, 'a parenthetical opening with Example is a reference parenthetical')
  assert.deepEqual(ofRule(rateText('We bound it (Example~\\ref{a} and Lemma~\\ref{b}).'), R2).map(h => h.match), [], 'Example is not an extra word')
})

test('R2 keeps e.g. whole when TeX spacing splits its punctuation', () => {
  for (const eg of [
    'We bound it (Lemma~\\ref{a}; e.\\ g.\\ Lemma~\\ref{b}).',
    'We bound it (Lemma~\\ref{a}; e.\\,g.\\ Lemma~\\ref{b}).',
    'We bound it (Lemma~\\ref{a}; e.~g.\\ Lemma~\\ref{b}).',
  ]) assert.deepEqual(ofRule(rateText(eg), R2).map(h => h.message), [], eg)
})

test('R2 says a parenthetical reference is a lightweight pointer, and suggests no environment', () => {
  const [h] = ofRule(rateText('We bound it (Lemma~\\ref{a} with the constant doubled).'), R2)
  assert.ok(h, 'R2 has a finding to read')
  assert.ok(h.message.includes('a parenthetical reference is a lightweight pointer, so keep it reference-only; move the explanation into the sentence.'), h.message)
  assert.doesNotMatch(h.message, /\bremarks?\b|\bdiscussion\b|\benvironment\b|\bblock\b|\\(?:paragraph|begin)\b/i)
})

test('R2 is forbidden with an in-paper reference and gives no finding on a \\cite parenthetical', () => {
  const inPaper = rateText('We bound it (Lemma~\\ref{a} with the constant doubled).\n\nWe bound it (\\eqref{b} with the constant doubled).')
  assert.equal(inPaper.forbidden.filter(h => h.rule === R2).length, 2, 'ref and eqref are forbidden')
  assert.equal(inPaper.discouraged.filter(h => h.rule === R2).length, 0)
  const external = rateText('We bound it (\\cite{a} for a textbook treatment).\n\nWe bound it (Theorem 2 of \\citet{b} with the constant doubled).')
  assert.deepEqual(ofRule(external, R2).map(h => h.match), [], 'a \\cite parenthetical is not forbidden or discouraged')
})

test('R2 accepts a reference qualified only by "with" or "at" and inline math', () => {
  for (const ok of [
    'We bound it (\\ref{a} with $\\eta=1$).',
    'We bound it (Lemma~\\ref{a} at $t=0$).',
  ]) assert.deepEqual(ofRule(rateText(ok), R2).map(h => h.match), [], ok)
  assert.equal(ofRule(rateText('We bound it (\\ref{a} with $\\eta=1$ fixed).'), R2).length, 1, 'a prose word beside the math fires')
})

test('R2 reads \\cref and \\autoref as in-paper references: forbidden', () => {
  const result = rateText('We bound it (\\cref{a} with the constant doubled).\n\nWe bound it (\\autoref{b} with the constant doubled).')
  assert.equal(result.forbidden.filter(h => h.rule === R2).length, 2)
})

test('R3 keeps e.g. whole: split by TeX spacing, {\\it e.g.,} and \\emph{e.g.} are not aside words', () => {
  const list = '(e.\\ g.\\ Assumption~\\ref{c}(a); {\\it e.g.,} Lemma~\\ref{d}(b); \\emph{e.g.} Step~\\ref{e}(c))'
  assert.deepEqual(ofRule(rateText(list), 'nested-parenthetical').map(h => h.match), [])
})

// ---------------------------------------------------------------------------
// The final split (paper-guidance-opus, chat#10684606). Inline sources are
// synthetic minimal phrases.

test('R1 fires on comma-led glosses only: a restrictive "for which" is part of a condition', () => {
  const R1 = 'gloss-in-statement'
  for (const gloss of [
    'If $A$ holds, then $B$ holds, which gives $C$.',
    'If $A$ holds, then $B$ holds, for which $C$ is sufficient.',
  ]) assert.equal(ofRule(rateText(`\\begin{lemma}\n${gloss}\n\\end{lemma}\n`), R1).length, 1, gloss)
  // the published shapes the reference implementation passes
  for (const restrictive of [
    'Let $R$ be any integer for which $R \\ge 1$. Then $B$ holds.',
    'Let $H$ be a set of functions for which $h$ is bounded. Then $B$ holds.',
    '\\begin{enumerate}\n\\item It satisfies $B$ for every sequence $g_j$ for which $d(g_j) \\to 0$.\n\\end{enumerate}',
  ]) assert.deepEqual(ofRule(rateText(`\\begin{theorem}\n${restrictive}\n\\end{theorem}\n`), R1).map(h => h.match), [], restrictive)
})

test('the incident form (Lemma~\\ref{a}, which does X) fires R1 inside a statement and R2 anywhere', () => {
  const incident = 'We bound it (Lemma~\\ref{a}, which does X).'
  assert.equal(ofRule(rateText(`\\begin{prop}\n${incident}\n\\end{prop}\n`), 'gloss-in-statement').length, 1, 'R1')
  const r2 = rateText(incident)
  assert.equal(r2.forbidden.filter(h => h.rule === R2).length, 1, 'R2')
})

test('R2 opens a reference parenthetical only with a reference or a reference word directly followed by one', () => {
  for (const aside of [
    'We bound it (Lemma 3 of \\cite{a}, with the constant doubled).',
    'We bound it (Section 2 and \\ref{a} together give the bound).',
    'We bound it (defined in~\\eqref{a} below).',
  ]) assert.deepEqual(ofRule(rateText(aside), R2).map(h => h.match), [], aside)
  for (const ref of [
    'We bound it (Lemma~\\ref{a} with the constant doubled).',
    'We bound it (Lemma \\ref{a} with the constant doubled).',
    'We bound it (\\autoref{a} with the constant doubled).',
  ]) assert.equal(ofRule(rateText(ref), R2).length, 1, ref)
})

test('R2 is silent on the published shapes the reference implementation passes', () => {
  for (const shape of [
    '(\\ref{a} with $\\eta$)',
    '(Example~\\ref{a})',
    '(via \\ref{a})',
    '(the exact parameters used are the same as those used in Table \\ref{a})',
    '(i.e., to solve \\ref{a})',
    '(as in \\ref{a})',
    '(in the sense of Section~\\ref{a})',
    '(e.g., \\ref{a})',
    '(as already required by Assumption \\ref{a})',
    '(dashed black line in Figure~\\ref{a})',
    '(see Appendix~\\ref{a} for the list of datasets)',
    '(similar to what we have done in Appendix~\\ref{a})',
    '(where $a_t$ defined in \\eqref{a})',
    '(where $a_t, b_t$ are defined in \\eqref{a})',
    '(shown in Appendix~\\ref{a})',
  ]) assert.deepEqual(ofRule(rateText(`We bound it ${shape}.`), R2).map(h => h.match), [], shape)
})

test('R3 masks a display the unit opens inside of: brackets before its \\end are math', () => {
  for (const fragment of [
    'a =& (\\sup_{x}|C_1(x)| + |C_2|) < \\infty,\n\\end{split}\n\\end{equation}\nas the second line shows.',
    '\\frac{1}{e_t(X_t)}(Y_t-\\mu_t(X_t, w))\n\\Big| H_t \\Big] \\\\\n\\end{aligned}\n\\end{equation*}',
  ]) assert.deepEqual(ofRule(rateText(fragment), 'nested-parenthetical').map(h => h.match), [], fragment)
  assert.equal(ofRule(rateText('a =& b,\n\\end{split}\n\\end{equation}\nas shown (in the two analogs of (a) here).'), 'nested-parenthetical').length, 1, 'prose after the \\end is still read')
})

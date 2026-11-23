// Paper rater against the paper corpus.
//
// Every fixture under test/fixtures/paper-rater/ is the smallest verbatim phrase
// of the paper's source that triggers its rule (the "before", from the passage
// Skip corrected) or clears it (the "after", from the replacement he went on
// with). fixtures.json records his correction's message ids and what shows the
// after was accepted.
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

test('every mechanical rule has a before/after fixture from a correction', () => {
  const covered = new Set(FIXTURES.rules.map(r => r.rule))
  for (const rule of RULES) assert.ok(covered.has(rule.id), `rule ${rule.id} has no fixture`)
  for (const f of FIXTURES.rules) {
    assert.ok(f.correction.length && f.correction.every(id => /^chat#\d+$/.test(id)), `${f.rule}: correction ids`)
    assert.ok(RULE_IDS.includes(f.rule), `${f.rule} is a rule`)
    const rule = RULES.find(r => r.id === f.rule)
    assert.deepEqual(rule.source.split(', '), f.correction, `${f.rule}: the rule names the correction its fixture quotes`)
  }
})

for (const f of FIXTURES.rules) {
  test(`${f.rule} fires on the passage Skip corrected (${f.correction[0]})`, () => {
    const hits = ofRule(rate(f.before), f.rule)
    assert.ok(hits.length > 0, `${f.rule} found nothing in ${f.before.path}`)
  })
  test(`${f.rule} is silent on the accepted replacement`, () => {
    const hits = ofRule(rate(f.after), f.rule)
    assert.deepEqual(hits.map(h => `${h.line}: ${h.match}`), [])
  })
}

// What each rule found, so a rule that fires for the wrong reason fails.
const EXPECTED_MATCH = {
  'gloss-in-statement': [/for which/, /It asks/, /, which is/],
  'comma-for-that-is': [/vanishes, \$\\bar\\pi \\to 0\$/, /standard error, \$\\bias/, /vanishes, \$\\overline/],
  'described-subset-of-assumption': [/the permutation and finite-population central-limit conditions of Assumption/],
  'parenthetical-more-than-ref': [/stated in symmetrized form/],
  'nested-parenthetical': [/corresponding to Assumption/],
  'defined-above': [/defined above/],
  'then-in-assumption': [/Then/],
  'summary-under-lead-in': [/\\paragraph\{Summary/],
  'undefined-symbol-in-statement': [/\\tau/],
  'subscript-collides-with-unit-index': [/\\Delta_\{?0/],
  'empirical-without-hat': [/G=\\Pn XX\^\\top/],
}
for (const f of FIXTURES.rules) {
  test(`${f.rule} reports the corrected words`, () => {
    const hits = ofRule(rate(f.before), f.rule)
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
  const statement = splitUnits(read(byRule['gloss-in-statement'].after.path), { file: 'x.tex' }).find(u => u.type === 'statement')
  assert.equal(statement.label, 'prop:permutation')
  assert.equal(statement.startLine, 2) // one provenance comment line precedes it
})

test('a recorded exception suppresses that rule on that unit only', () => {
  const f = FIXTURES.rules.find(r => r.rule === 'gloss-in-statement')
  const result = rate(f.before, { exceptions: [{ unit: 'prop:permutation', rule: 'gloss-in-statement', reason: 'fixture: exception path' }] })
  assert.equal(ofRule(result, 'gloss-in-statement').length, 0)
  assert.ok(result.excepted.some(e => e.rule === 'gloss-in-statement' && e.exception.reason === 'fixture: exception path'))
  const otherRule = rate(f.before, { exceptions: [{ unit: 'prop:permutation', rule: 'comma-for-that-is', reason: 'fixture: another rule' }] })
  assert.ok(ofRule(otherRule, 'gloss-in-statement').length > 0, 'an exception for another rule does not suppress this one')
  assert.throws(() => rate(f.before, { exceptions: [{ unit: 'prop:permutation', rule: 'gloss-in-statement' }] }), /reason/)
  assert.throws(() => rate(f.before, { exceptions: [{ unit: 'prop:permutation', rule: 'no-such-rule', reason: 'x' }] }), /unknown rule/)
})

test('findings are limited to the units that changed since the previous revision', () => {
  // Two consecutive revisions: the lemma's opening was rewritten (chat#10668514);
  // the assumption, which cites "the positive-part clauses of Assumptions",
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

import assert from 'node:assert/strict'
import test from 'node:test'
import { parseAuxCrefTypes, sourceCrefNames } from '../shared/tex-aux-labels.mjs'
import { crefDisplay } from '../shared/cref-display.mjs'

// cleveref's documented .aux records: a lemma numbered on the theorem counter
// still records its own type, which the label spelling cannot tell.
const aux = String.raw`\newlabel{thm:a}{{1}{1}{}{theorem.1}{}}
\newlabel{thm:a@cref}{{[theorem][1][]1}{[1][1][]1}}
\newlabel{x:b}{{2}{1}{}{theorem.2}{}}
\newlabel{x:b@cref}{{[lemma][2][]2}{[1][1][]1}}
\newlabel{eq:d}{{1}{1}{}{equation.1}{}}
\newlabel{eq:d@cref}{{[equation][1][]1}{[1][1][]1}}
\newlabel{cl:c@cref}{{[claim][1][]1}{[1][1][]1}}
\newlabel{plain}{{3}{2}{}{section.3}{}}`

test('reads each label\'s cleveref type, never its spelling', () => {
  assert.deepEqual(Object.fromEntries(parseAuxCrefTypes(aux)), { 'thm:a': 'theorem', 'x:b': 'lemma', 'eq:d': 'equation', 'cl:c': 'claim' })
})

test('the paper\'s own names win; \\crefname is capitalised for \\Cref', () => {
  const names = sourceCrefNames(['\\crefname{claim}{assertion}{assertions}\n\\Crefname{lemma}{Hilfssatz}{Hilfssätze}'])
  assert.deepEqual(Object.fromEntries(names), { claim: 'Assertion', lemma: 'Hilfssatz' })
})

test('prints what \\Cref prints, and nothing for a type cleveref would not name', () => {
  assert.equal(crefDisplay({ type: 'lemma', number: '2' }), 'Lemma 2')
  assert.equal(crefDisplay({ type: 'equation', number: '1' }), 'Equation (1)')
  assert.equal(crefDisplay({ type: 'claim', name: 'Assertion', number: '1' }), 'Assertion 1')
  assert.equal(crefDisplay({ type: 'claim', number: '1' }), null)
  assert.equal(crefDisplay({ number: '3' }), null, 'no cleveref record, no name')
})

test('a commented-out name is not a name; an escaped percent does not start a comment', () => {
  const names = sourceCrefNames([String.raw`% \Crefname{equation}{Identity}{Identities}
Half, 50\% of it, \crefname{claim}{assertion}{assertions} % \Crefname{claim}{Nope}{Nopes}
  %\crefname{lemma}{hilfssatz}{hilfssätze}`])
  assert.deepEqual(Object.fromEntries(names), { claim: 'Assertion' })
  assert.equal(crefDisplay({ type: 'equation', name: names.get('equation'), number: '1' }), 'Equation (1)')
})

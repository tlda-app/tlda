import assert from 'node:assert/strict'
import test from 'node:test'
import { parseAuxLabels } from '../shared/tex-aux-labels.mjs'

test('compiled destinations survive nested titles and counter aliases', () => {
  const labels = parseAuxLabels(String.raw`
\newlabel{prop:first}{{S7.3}{105}{A \emph{nested} title}{lemma.S7.3}{}}
\newlabel{lem:second}{{S7.3}{108}{}{lemma.S7.6}{}}
\newlabel{eq:third}{{S7.3}{100}{}{equation.7.3}{}}
\newlabel{lem:second@cref}{{[lemma][6][]S7.3}{108}}
\newlabel{plain}{{2}{3}}
`)
  assert.deepEqual(labels.map(l => [l.label, l.number, l.page, l.anchor]), [
    ['prop:first', 'S7.3', 105, 'lemma.S7.3'],
    ['lem:second', 'S7.3', 108, 'lemma.S7.6'],
    ['eq:third', 'S7.3', 100, 'equation.7.3'],
    ['plain', '2', 3, ''],
  ])
  assert.equal(labels[0].title, String.raw`A \emph{nested} title`)
})

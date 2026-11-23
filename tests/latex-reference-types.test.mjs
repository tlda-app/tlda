import test from 'node:test'
import assert from 'node:assert/strict'
import { declaredLabelTypes, labelIndexType } from '../shared/tex-label-types.mjs'
import { buildTheoremRefRegex } from '../shared/doc-refs.mjs'
import { buildRefResolver, findRefs } from '../src/docLinks.ts'

test('declared result type wins over an obsolete label and shared counter', () => {
  const types = declaredLabelTypes([
    String.raw`\newtheorem{claim}[lemma]{Proposition}
      \newtheorem{observation}{Corollary}`,
    String.raw`\begin{claim}\label{cor:old-name}
      \begin{equation}\label{lem:old-equation}x=1\end{equation}
      \end{claim}
      \begin{observation}\label{prop:old-name}Text\end{observation}`,
  ])
  assert.equal(labelIndexType('cor:old-name', types), 'prop')
  assert.equal(labelIndexType('lem:old-equation', types), 'eq')
  assert.equal(labelIndexType('prop:old-name', types), 'cor')
  assert.equal(labelIndexType('sec:untouched', types), 'sec')
  const oldResolve = buildRefResolver({ meta: {}, lines: {} }, {
    'cor:old-name': { label: 'cor:old-name', type: 'cor', number: '3.1', page: 21 },
  })
  assert.equal(oldResolve(findRefs('Proposition 3.1')[0]), null)
  const resolve = buildRefResolver({ meta: {}, lines: {} }, {
    'cor:old-name': { label: 'cor:old-name', type: labelIndexType('cor:old-name', types), number: '3.1', page: 21 },
  })
  for (const ref of findRefs('Proposition 3.1. Proposition 3.1')) {
    assert.equal(ref.value, '3.1')
    assert.deepEqual(resolve(ref), { page: 21 })
  }
})

test('reference punctuation stays outside the reference for browser and agent', () => {
  const text = 'Proposition 3.1. Lemma S7.1. Lemma C.10, Theorem 12.'
  assert.deepEqual([...text.matchAll(buildTheoremRefRegex())].map(m => m[2]), ['3.1', 'S7.1', 'C.10', '12'])
  assert.deepEqual(findRefs(text).map(ref => ref.text), ['Proposition 3.1', 'Lemma S7.1', 'Lemma C.10', 'Theorem 12'])
  const resolve = buildRefResolver({ meta: {}, lines: {} }, {
    x: { label: 'x', type: 'lem', number: 'S7.1', page: 50 },
  })
  assert.deepEqual(resolve(findRefs('Lemma S7.1.')[0]), { page: 50 })
})

test('chat references keep exact rendered regions and refresh target offsets after rebuild', () => {
  let labels = [
    { label: 'th:main', type: 'thm', number: '3.1', page: 18, yTop: 461.6, yBottom: 600.4 },
    { label: 'cor:main', type: 'cor', number: '3.1', page: 21, yTop: 20, yBottom: 140 },
    { label: 'lem:supp', type: 'lem', number: 'S7.4', page: 169, yTop: 112, yBottom: 219 },
  ]
  const resolve = buildRefResolver({ meta: {}, lines: {} }, {}, () => labels)
  assert.deepEqual(resolve(findRefs('Theorem 3.1')[0]), { page: 18, label: 'th:main', pdfY: 461.6, pdfYBottom: 600.4 })
  assert.equal(resolve(findRefs('Corollary 3.1')[0]).page, 21)
  labels = labels.map(label => ({ ...label, page: label.page + 2 }))
  assert.equal(resolve(findRefs('Lemma S7.4')[0]).page, 171)
})

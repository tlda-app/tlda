// Moved with the rule from dot-claude test/tex-lint-hook.test.mjs, unchanged.
import assert from 'node:assert/strict'
import test from 'node:test'

import { lintSectionOrientation } from './section-orientation.mjs'

test('lintSectionOrientation asks for an orientation and names a missing item', () => {
  const orientation = [
    '\\begin{orientation}',
    '\\item[Reference] This is the permutation version of Lemma~\\ref{lem:a}. The same statement.',
    '\\item[Differences] The permuted indicators are dependent.',
    '\\item[Idea] One comparison inequality.',
    '\\item[Intention] As close to the reference as possible.',
    '\\end{orientation}',
  ]
  const body = ['\\begin{lemma}\\label{lem:b}', 'Let $x$ be real. Then $x=x$.', '\\end{lemma}', '\\begin{proof}', 'Immediate.', '\\end{proof}']
  const bare = ['\\section{Permutation Inference}', '\\subsection{Weight Convergence}\\label{sec:w}', ...body].join('\n')
  const typoFix = new Set(['Let $x$ be real. Then $x=x$.'])
  const newProof = new Set(['\\begin{proof}', 'Immediate.', '\\end{proof}'])

  // Main text: no block is owed; one that is there is checked.
  const main = 'sections/estimator.tex'
  assert.deepEqual(lintSectionOrientation(bare, main), [])
  assert.deepEqual(lintSectionOrientation(bare, main, { addedLines: newProof }), [])
  const oriented = ['\\section{Permutation Inference}', '\\subsection{Weight Convergence}', ...orientation, ...body].join('\n')
  assert.deepEqual(lintSectionOrientation(oriented, main), [])
  const orientedAbove = ['\\section{Permutation Inference}', ...orientation, '\\subsection{Weight Convergence}', ...body].join('\n')

  const partial = oriented.replace('\\item[Differences] The permuted indicators are dependent.\n', '').replace('\\item[Idea] One comparison inequality.\n', '')
  const missing = lintSectionOrientation(partial, main)
  assert.equal(missing.length, 1)
  assert.match(missing[0].message, /missing \\item\[Differences\], \\item\[Idea\]/)
  assert.deepEqual(lintSectionOrientation(partial.replace('\\begin{orientation}', '\\begin{orientation}[done]'), main), [], 'an orientation marked done is not checked')
  assert.deepEqual(lintSectionOrientation(partial.replace('\\begin{orientation}', '\\begin{orientation}[done Nov 23, 9:43 PM]'), main), [], 'done may carry the time he passed it')

  // Appendix: every section and subsection has its own, and any edit there is told.
  const appendix = 'appendix_folder/appendix_e.tex'
  const both = lintSectionOrientation(bare, appendix, { addedLines: typoFix })
  assert.deepEqual(both.map(f => f.line), [1, 2])
  assert.match(both[0].message, /"Permutation Inference" has no orientation/)
  const sectionOnly = lintSectionOrientation(orientedAbove, appendix, { addedLines: typoFix })
  assert.equal(sectionOnly.length, 1)
  assert.match(sectionOnly[0].message, /"Weight Convergence" has no orientation/)
  const full = ['\\section{Permutation Inference}', ...orientation, '\\subsection{Weight Convergence}', ...orientation, ...body].join('\n')
  assert.deepEqual(lintSectionOrientation(full, appendix), [])
  const twoSubsections = [full, '\\subsection{Assembly}', 'Text.'].join('\n')
  assert.deepEqual(lintSectionOrientation(twoSubsections, appendix, { addedLines: typoFix }), [], 'an untouched subsection is not reported on its own')
  const untouched = [bare, '\\subsection{Assembly}', 'Text.'].join('\n')
  assert.match(lintSectionOrientation(untouched, appendix, { addedLines: typoFix }).at(-1).message, /1 other sections and subsections of this appendix have no orientation/)
  const passedSection = full.replace('\\subsection{Weight Convergence}\n\\begin{orientation}', '\\subsection{Weight Convergence}\n\\begin{orientation}[done Nov 23, 9:43 PM]')
  assert.deepEqual(lintSectionOrientation(passedSection, appendix), [], 'reading a passed section reports nothing')
  const editPassed = lintSectionOrientation(passedSection, appendix, { addedLines: typoFix })
  assert.equal(editPassed.length, 1)
  assert.match(editPassed[0].message, /marked done Nov 23, 9:43 PM, and this edit adds text under it/)
  assert.deepEqual(lintSectionOrientation(bare, 'deck.qmd'), [])
})

test('in a manuscript, only the sections after \\appendix owe an orientation', () => {
  // As the paper's revision/manuscript.tex is laid out: the body's sections,
  // then \appendix, then the published appendix's heading.
  const manuscript = [
    '\\section{Introduction}', '\\input{sections/introduction}',
    '\\section{Framework}', '\\input{sections/framework}',
    '\\section{Conclusion}\\label{sec:conc}', '\\input{sections/conclusion}',
    '\\appendix',
    '\\section{Additional details}', '\\input{sections/appendix_published}',
  ].join('\n')
  const findings = lintSectionOrientation(manuscript, 'revision/manuscript.tex')
  assert.deepEqual(findings.map(f => f.line), [8])
  assert.match(findings[0].message, /"Additional details" has no orientation/)
  // A body section's block is still checked for its items, as outside an appendix.
  const partialBody = manuscript.replace('\\input{sections/framework}', '\\begin{orientation}\n\\item[Reference] R.\n\\end{orientation}\n\\input{sections/framework}')
  assert.ok(lintSectionOrientation(partialBody, 'revision/manuscript.tex').some(f => /missing \\item\[Differences\]/.test(f.message)))
  // A file with no \appendix and no appendix name owes nothing.
  assert.deepEqual(lintSectionOrientation(manuscript.replace('\\appendix\n', ''), 'revision/manuscript.tex'), [])
})

// Orientation findings as document build warnings, read from a real git
// repository laid out like a paper's shadow repository.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { orientationWarnings, ORIENTATION_CATEGORY } from './orientation-warnings.mjs'

const block = status => [
  `\\begin{orientation}${status ? `[${status}]` : ''}`,
  '\\item[Reference] The asymptotic-linearity theorem.',
  '\\item[Differences] The permuted indicators are dependent.',
  '\\item[Idea] The comparison inequality.',
  '\\item[Intention] As close to the reference as possible.',
  '\\end{orientation}',
].join('\n')

function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'orientation-warnings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'v')
  return dir
}

test('each appendix section without an orientation is a warning at its heading line', async t => {
  const dir = repo(t, {
    'revision/manuscript.tex': '\\section{Introduction}\nWe study a sum.\n',
    'revision/appendix_folder/appendix_e.tex': [
      '\\section{Proofs}', block(''), 'This appendix proves the bounds.',
      '\\subsection{Proof of the tail bound}', 'We bound the tail by Markov.',
      '\\subsection{Proof of the variance bound}', block('done Nov 23, 9:43 PM'), 'By Chebyshev.',
    ].join('\n'),
    'notes/readme.md': '# not tex\n',
  })
  const warnings = await orientationWarnings(dir)
  assert.deepEqual(warnings.map(w => [w.category, w.file, w.line]), [
    [ORIENTATION_CATEGORY, 'revision/appendix_folder/appendix_e.tex', 9],
  ])
  assert.match(warnings[0].message, /^Orientation: "Proof of the tail bound" has no orientation \(Reference, Differences, Idea, Intention\)$/)
})

test('a block missing an item is a warning at the block', async t => {
  const partial = block('').replace('\\item[Idea] The comparison inequality.\n', '')
  const dir = repo(t, { 'appendix.tex': ['\\section{Proofs}', partial, 'Text.'].join('\n') })
  const warnings = await orientationWarnings(dir)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].line, 2)
  assert.match(warnings[0].message, /missing \\item\[Idea\]/)
})

test('a paper with every appendix section oriented has no warnings', async t => {
  const dir = repo(t, { 'appendix.tex': ['\\section{Proofs}', block(''), 'Text.', '\\subsection{Tail}', block('done'), 'Markov.'].join('\n') })
  assert.deepEqual(await orientationWarnings(dir), [])
})

test('a check that cannot read the repository says so as a warning', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orientation-warnings-empty-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const warnings = await orientationWarnings(dir)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].category, ORIENTATION_CATEGORY)
  assert.match(warnings[0].message, /^Orientation check did not run at .*: /)
})

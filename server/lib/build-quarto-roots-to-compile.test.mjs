import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ordinaryRootsToCompile } from './build-quarto-project.mjs'

// Opening a markdown chip from chat adds the .md to the project. That used to
// re-render every chapter, R chunks and all, for a file no chapter uses.
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-roots-'))
  mkdirSync(join(dir, 'exams', 'shared'), { recursive: true })
  writeFileSync(join(dir, 'exams', 'final.qmd'), '# Final\n\n{{< include shared/code.qmd >}}\n\nText.\n')
  writeFileSync(join(dir, 'exams', 'shared', 'code.qmd'), '```{r}\nx <- 1\n```\n')
  writeFileSync(join(dir, 'exams', 'midterm.qmd'), '# Midterm\n')
  return dir
}
const roots = ['exams/final.qmd', 'exams/midterm.qmd']
const retained = () => true

test('a markdown file no root uses compiles no root', () => {
  const dir = project()
  try { assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['notes/chip.md'], retained), []) } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a change to a root, or to a file it includes, compiles that root only', () => {
  const dir = project()
  try {
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['exams/midterm.qmd'], retained), ['exams/midterm.qmd'])
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['exams/shared/code.qmd', 'notes/chip.md'], retained), ['exams/final.qmd'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('changed declared roots compile even when they are missing from projectDir', () => {
  const missingRoots = [
    'chapters/chapter-sampling-with-replacement.qmd',
    'chapters/chapter-sampling-without-replacement.qmd',
    'chapters/chapter-joint-distributions-and-independence.qmd',
  ]
  for (const root of missingRoots) {
    const dir = mkdtempSync(join(tmpdir(), 'tlda-roots-missing-'))
    try {
      assert.equal(existsSync(join(dir, root)), false)
      const rootDecisions = []
      assert.deepEqual(
        ordinaryRootsToCompile([root], dir, [root], retained, rootDecision => rootDecisions.push(rootDecision)),
        [root],
      )
      assert.deepEqual(rootDecisions, [{
        root,
        exists: false,
        retained: true,
        closureChangeIntersection: { scanned: false, reason: 'changed-root' },
      }])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('anything that is not a document, an unknown change set, or no retained build compiles every root', () => {
  const dir = project()
  try {
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['data/polls.csv'], retained), roots)
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['_quarto.yml'], retained), roots)
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['notes/chip.md', 'class.scss'], retained), roots)
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, null, retained), roots)
    assert.deepEqual(ordinaryRootsToCompile(roots, dir, ['notes/chip.md'], () => false), roots)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

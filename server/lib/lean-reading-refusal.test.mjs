// A refused Lean block's document warning names what to do about it.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scanTexDependencyClosure } from '../../shared/tex-deps.mjs'
import { leanReadingRefusalWarnings } from './lean-reading.mjs'

function refusalsOf(t, files, root, documentRoots) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-refusal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  let refusals = []
  scanTexDependencyClosure(root, dir, { documentRoots, onCompanions: found => { refusals = found.refusals } })
  return leanReadingRefusalWarnings(refusals).map(warning => warning.message)
}

test('two targets defining a label: the warning says how to choose one', t => {
  assert.deepEqual(refusalsOf(t, {
    'paperA.tex': String.raw`\label{thm:x}`, 'paperB.tex': String.raw`\label{thm:x}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:x} ----`,
  }, 'paperA.tex', ['paperA.tex', 'paperB.tex']), [
    String.raw`checks/R.lean:1: WARN: \ref{thm:x} is refused: it is defined in more than one TeX target (paperA, paperB); write \ref{<target>/thm:x}, e.g. \ref{paperA/thm:x}, to choose one`,
  ])
})

test('two roots sharing a file name: the warning names both and says to rename one, suggesting no qualifier', t => {
  const files = { 'a/main.tex': String.raw`\label{thm:x}`, 'b/main.tex': String.raw`\label{thm:x}`, 'checks/R.lean': String.raw`-- ---- \ref{thm:x} ----` }
  const [message] = refusalsOf(t, files, 'a/main.tex', ['a/main.tex', 'b/main.tex'])
  assert.equal(message, String.raw`checks/R.lean:1: WARN: \ref{thm:x} is refused: a/main.tex and b/main.tex share the target name main, so no \ref{<target>/...} can choose between them; rename one of those roots`)
  assert.doesNotMatch(message, /main\/main/)
  // The qualified form is refused the same way.
  files['checks/R.lean'] = String.raw`-- ---- \ref{main/thm:x} ----`
  const [qualified] = refusalsOf(t, files, 'a/main.tex', ['a/main.tex', 'b/main.tex'])
  assert.match(qualified, /^checks\/R\.lean:1: WARN: \\ref\{main\/thm:x\} is refused: a\/main\.tex and b\/main\.tex share the target name main/)
})

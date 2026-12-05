import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beamerRoots, declaresBeamer } from './beamer-roots.mjs'

test('a root is a Beamer deck by its own \\documentclass, options and spacing allowed', () => {
  assert.equal(declaresBeamer('\\documentclass{beamer}\n'), true)
  assert.equal(declaresBeamer('\\documentclass[aspectratio=169, 11pt]{beamer}'), true)
  assert.equal(declaresBeamer('\\documentclass [t] { beamer }'), true)
  assert.equal(declaresBeamer('\\documentclass{article}\n\\usepackage{beamerarticle}'), false)
  // A commented-out class line is not the class.
  assert.equal(declaresBeamer('% \\documentclass{beamer}\n\\documentclass{article}'), false)
  assert.equal(declaresBeamer('\\documentclass{article} % was \\documentclass{beamer}'), false)
  // An escaped percent does not start a comment.
  assert.equal(declaresBeamer('\\newcommand{\\pct}{50\\%} \\documentclass{beamer}'), true)
})

test('only TeX roots are read, each from the source directory, and only when there is one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beamer-roots-'))
  try {
    mkdirSync(join(dir, 'talks'))
    writeFileSync(join(dir, 'paper.tex'), '\\documentclass{article}\n')
    writeFileSync(join(dir, 'talks', 'talk.tex'), '\\documentclass{beamer}\n')
    writeFileSync(join(dir, 'notes.md'), '\\documentclass{beamer}\n')
    const project = { documentRoots: [
      { path: 'paper.tex', format: 'svg' }, { path: 'talks/talk.tex', format: 'svg' },
      { path: 'notes.md', format: 'markdown' }, { path: 'missing.tex', format: 'svg' },
    ] }
    assert.deepEqual([...beamerRoots(project, () => dir)], ['talks/talk.tex'])
    let asked = 0
    assert.deepEqual([...beamerRoots({ documentRoots: [{ path: 'notes.md', format: 'markdown' }] }, () => { asked++; return dir })], [])
    assert.equal(asked, 0, 'a project with no TeX root never needs its source directory')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

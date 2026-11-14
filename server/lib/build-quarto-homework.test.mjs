import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildQuartoProject, stageRootOutputs } from './build-quarto-project.mjs'

// Real Quarto, real pre-render, real staging and linking: the homework master
// and its generated handout, rendered by the build exactly as a homework
// project is. Plain markdown, so no R is needed.
const quartoInstalled = ['/Applications/quarto/bin/quarto', '/usr/local/bin/quarto', '/opt/homebrew/bin/quarto'].some(existsSync)
const options = { skip: quartoInstalled ? false : 'Quarto is not installed on this machine' }

const MASTER = `---
title: "Homework 1"
---

## Question 1

Say something.

::: {.callout-solution}
The answer is 42.
:::

## Question 2

Say something else.
`

// The course's make-handout.py, reduced to what the build relies on: the
// handout is the master minus its solution blocks, named after the master.
const MAKE_HANDOUT = `import re, sys
master, handout = sys.argv[-2], sys.argv[-1]
text = open(master).read()
if '--leak' not in sys.argv:
    text = re.sub(r'^::: \\{\\.callout-solution\\}\\n.*?^:::\\n', '', text, flags=re.S | re.M)
text = text.replace('---\\n', '---\\noutput-file: hw.html\\n', 1)
open(handout, 'w').write(text)
`

function homeworkProject({ leak = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'homework-build-test-'))
  const projectDir = join(base, 'tree')
  mkdirSync(join(projectDir, 'homework'), { recursive: true })
  mkdirSync(join(projectDir, 'bin'))
  writeFileSync(join(projectDir, '_quarto.yml'), [
    'project:', '  type: default', '  output-dir: _output', '  render:', '    - homework/hw.qmd',
    '  pre-render:', `    - python3 bin/make-handout.py${leak ? ' --leak' : ''} homework/hw.qmd homework/hw.handout.qmd`,
    'format: html', '',
  ].join('\n'))
  writeFileSync(join(projectDir, 'bin', 'make-handout.py'), MAKE_HANDOUT)
  writeFileSync(join(projectDir, 'homework', 'hw.qmd'), MASTER)
  return { base, projectDir }
}

const handoutTrees = () => new Set(readdirSync(tmpdir()).filter(name => name.startsWith('tlda-handout-')))

async function build(projectDir, base) {
  const lines = []
  const startedAt = Date.now()
  const result = await buildQuartoProject('hw', line => lines.push(String(line)), {
    projectDir, outputDir: join(base, 'out'), storeRoot: join(base, 'store'),
    sourceRevision: 'rev-1', project: { name: 'hw', mainFile: 'homework/hw.qmd', format: 'qmd' },
    ordinaryRoots: ['homework/hw.qmd'],
  })
  return { result, lines, wallMs: Date.now() - startedAt }
}

test('a homework master and its handout render at once and both are staged, marked and cleaned up', options, async () => {
  const { base, projectDir } = homeworkProject()
  const before = handoutTrees()
  try {
    const { result, lines, wallMs } = await build(projectDir, base)
    assert.equal(result.ok, true, lines.join('\n'))
    // Overlap, not order: rendered one after the other, the build's wall clock
    // can never be shorter than the two renders added together.
    const renderMs = Number(lines.join('\n').match(/render (\d+)ms over 2 output\(s\)/)?.[1])
    assert.ok(wallMs < renderMs, `wall ${wallMs}ms is not shorter than the two renders' ${renderMs}ms`)

    const solutions = readFileSync(join(base, 'out', 'homework', 'hw-solutions.html'), 'utf8')
    const handout = readFileSync(join(base, 'out', 'homework', 'hw.html'), 'utf8')
    assert.match(solutions, /The answer is 42/)
    assert.doesNotMatch(handout, /The answer is 42|callout-solution/)
    // Source-line markers reach both pages: the handout was generated from
    // the marked master, so its blocks map back to the master's lines.
    for (const page of [solutions, handout]) assert.match(page, /data-source-line/)
    assert.doesNotMatch(handout, /tlda-src-line|TLDA_SRC/i)
    assert.equal(readFileSync(join(projectDir, 'homework', 'hw.qmd'), 'utf8'), MASTER)
    assert.equal(readFileSync(join(projectDir, '_quarto.yml'), 'utf8').includes('pre-render:'), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
  assert.deepEqual([...handoutTrees()].filter(name => !before.has(name)), [])
})

test('a handout carrying a solution is refused, and nothing is left behind', options, async () => {
  const { base, projectDir } = homeworkProject({ leak: true })
  const before = handoutTrees()
  try {
    const { result } = await build(projectDir, base)
    assert.equal(result.ok, false)
    assert.match(result.rootFailures[0].error, /handout contains a solution block/)
    assert.equal(existsSync(join(base, 'out', 'homework', 'hw.html')), false)
    assert.equal(readFileSync(join(projectDir, 'homework', 'hw.qmd'), 'utf8'), MASTER)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
  assert.deepEqual([...handoutTrees()].filter(name => !before.has(name)), [])
})

// No Quarto: the two render trees as a warm build leaves them. The handout's
// tree is a clone of a tree that already held an earlier master render, so it
// carries a stale `hw_files` the handout page never names, beside the master's
// fresh one in the other tree.
test('a stale companion tree the handout never names is not staged against the master\'s fresh one', () => {
  const base = mkdtempSync(join(tmpdir(), 'homework-stage-test-'))
  const page = (dir, file, figure) => {
    mkdirSync(join(dir, '_output', 'homework'), { recursive: true })
    writeFileSync(join(dir, '_output', 'homework', file), `<html><body><img src="${figure}"></body></html>`)
  }
  const figure = (dir, path, bytes) => {
    mkdirSync(join(dir, '_output', 'homework', path, '..'), { recursive: true })
    writeFileSync(join(dir, '_output', 'homework', path), bytes)
  }
  const master = join(base, 'tree')
  const handout = join(base, 'handout')
  page(master, 'hw-solutions.html', 'hw_files/figure-html/plot.svg')
  figure(master, 'hw_files/figure-html/plot.svg', '<svg>new</svg>')
  page(handout, 'hw.html', 'hw.handout_files/figure-html/plot.svg')
  figure(handout, 'hw.handout_files/figure-html/plot.svg', '<svg>handout</svg>')
  figure(handout, 'hw_files/figure-html/plot.svg', '<svg>old</svg>')
  let staged = null
  try {
    staged = stageRootOutputs(master, 'homework/hw.qmd', [
      join(master, '_output', 'homework', 'hw-solutions.html'),
      join(handout, '_output', 'homework', 'hw.html'),
    ], () => {}, 'build-1')
    const read = path => readFileSync(join(staged, 'homework', path), 'utf8')
    assert.equal(read('hw_files/figure-html/plot.svg'), '<svg>new</svg>')
    assert.equal(read('hw.handout_files/figure-html/plot.svg'), '<svg>handout</svg>')
  } finally {
    if (staged) rmSync(staged, { recursive: true, force: true })
    rmSync(base, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zipSync } from 'fflate'

import { buildQuartoProject, stageRootOutputs } from './build-quarto-project.mjs'
import { inventoryRenderedDocuments } from './publication-inventory.mjs'
import {
  assertCleanHandoutArchive,
  assertCleanStudentPage,
  stripStudentArtifacts,
} from './student-companions.mjs'

// Real Quarto, real filtered pre-render, real staging and linking: ordinary
// authoring renders the homework master once as `homework/hw-solutions.html`
// (`variant: 'solutions'`), without building Classroom student handouts or
// `.zip` archives on every author edit.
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

const CHECK_MACROS = `import { readFileSync } from 'node:fs'
for (const file of process.argv.slice(2)) {
  if (readFileSync(file, 'utf8').includes('\\\\undefinedmacro')) { console.error(file + ': undefined macro \\\\undefinedmacro'); process.exit(1) }
}
`

function homeworkProject(master = MASTER) {
  const base = mkdtempSync(join(tmpdir(), 'homework-build-test-'))
  const projectDir = join(base, 'tree')
  mkdirSync(join(projectDir, 'homework'), { recursive: true })
  mkdirSync(join(projectDir, 'bin'), { recursive: true })
  mkdirSync(join(projectDir, 'scripts'), { recursive: true })
  writeFileSync(join(projectDir, '_quarto.yml'), [
    'project:',
    '  type: default',
    '  output-dir: _output',
    '  render:',
    '    - homework/hw.qmd',
    '  pre-render:',
    '    - bin/build-handouts.py',
    '    - python3 bin/make-handout.py homework/hw.qmd homework/hw.handout.qmd',
    '    - node bin/check-macros-defined.mjs --book',
    '    - python3 scripts/user-hook.py',
    'format: html',
    '',
  ].join('\n'))
  // Classroom hooks fail loudly if authoring ever invokes them.
  writeFileSync(
    join(projectDir, 'bin', 'build-handouts.py'),
    'import sys; sys.stderr.write("build-handouts.py should not run in authoring\\n"); sys.exit(99)\n',
  )
  writeFileSync(
    join(projectDir, 'bin', 'make-handout.py'),
    'import sys; sys.stderr.write("make-handout.py should not run in authoring\\n"); sys.exit(98)\n',
  )
  writeFileSync(join(projectDir, 'bin', 'check-macros-defined.mjs'), CHECK_MACROS)
  writeFileSync(
    join(projectDir, 'scripts', 'user-hook.py'),
    'from pathlib import Path\nPath("user-hook-ran.txt").write_text("yes")\n',
  )
  writeFileSync(join(projectDir, 'homework', 'hw.qmd'), master)
  return { base, projectDir }
}

const handoutTrees = () => new Set(readdirSync(tmpdir()).filter(name => name.startsWith('tlda-handout-')))

async function build(projectDir, base) {
  const lines = []
  const result = await buildQuartoProject('hw', line => lines.push(String(line)), {
    projectDir,
    outputDir: join(base, 'out'),
    storeRoot: join(base, 'store'),
    sourceRevision: 'rev-1',
    project: { name: 'hw', mainFile: 'homework/hw.qmd', format: 'qmd' },
    ordinaryRoots: ['homework/hw.qmd'],
  })
  return { result, lines }
}

test('authoring renders a homework master once as hw-solutions.html (variant: solutions), skips Classroom handout/zip hooks, keeps user pre-render hooks, and refuses direct publication', options, async () => {
  const { base, projectDir } = homeworkProject()
  const originalQuartoYml = readFileSync(join(projectDir, '_quarto.yml'), 'utf8')
  const before = handoutTrees()
  try {
    const { result, lines } = await build(projectDir, base)
    assert.equal(result.ok, true, lines.join('\n'))
    assert.match(lines.join('\n'), /render \d+ms over 1 output\(s\)/)

    const outDir = join(base, 'out')
    const solutions = readFileSync(join(outDir, 'homework', 'hw-solutions.html'), 'utf8')
    assert.match(solutions, /Question 1/)
    assert.match(solutions, /The answer is 42/)
    assert.match(solutions, /data-source-line/)
    assert.doesNotMatch(solutions, /tlda-src-line|TLDA_SRC/i)

    assert.equal(existsSync(join(outDir, 'homework', 'hw.html')), false, 'no eager student handout HTML during authoring')
    assert.equal(existsSync(join(outDir, 'homework', 'handouts', 'hw-handout.zip')), false, 'no eager student zip during authoring')
    assert.equal(readFileSync(join(projectDir, 'user-hook-ran.txt'), 'utf8'), 'yes', 'user pre-render hook still executes')

    const pageInfo = JSON.parse(readFileSync(join(outDir, 'page-info.json'), 'utf8'))
    assert.equal(pageInfo.length, 1)
    assert.equal(pageInfo[0].file, 'homework/hw-solutions.html')
    assert.equal(pageInfo[0].variant, 'solutions')

    assert.throws(
      () => inventoryRenderedDocuments(outDir),
      /is a solutions page and its student page homework\/hw\.html is not in this build; a publication never posts solutions/,
    )

    assert.equal(readFileSync(join(projectDir, 'homework', 'hw.qmd'), 'utf8'), MASTER)
    assert.equal(readFileSync(join(projectDir, '_quarto.yml'), 'utf8'), originalQuartoYml)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
  assert.deepEqual([...handoutTrees()].filter(name => !before.has(name)), [])
})

test('an undefined course macro stops the build of the root that uses it', options, async () => {
  const { base, projectDir } = homeworkProject(MASTER.replace('Say something.', 'Say $\\undefinedmacro$.'))
  try {
    const { result } = await build(projectDir, base)
    assert.equal(result.ok, false)
    assert.match(result.rootFailures[0].error, /undefined macro check: exited 1:\nhomework\/hw\.qmd: undefined macro \\undefinedmacro/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('stageRootOutputs uses the single-output fast path for one output and isolates companions across multiple outputs', () => {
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
  let single = null
  let staged = null
  try {
    single = stageRootOutputs(master, 'homework/hw.qmd', [
      join(master, '_output', 'homework', 'hw-solutions.html'),
    ], () => {}, 'build-single')
    assert.doesNotMatch(single, /artifact-stage-many-/)
    assert.equal(readFileSync(join(single, 'homework', 'hw_files/figure-html/plot.svg'), 'utf8'), '<svg>new</svg>')

    staged = stageRootOutputs(master, 'homework/hw.qmd', [
      join(master, '_output', 'homework', 'hw-solutions.html'),
      join(handout, '_output', 'homework', 'hw.html'),
    ], () => {}, 'build-1')
    assert.match(staged, /artifact-stage-many-/)
    const read = path => readFileSync(join(staged, 'homework', path), 'utf8')
    assert.equal(read('hw_files/figure-html/plot.svg'), '<svg>new</svg>')
    assert.equal(read('hw.handout_files/figure-html/plot.svg'), '<svg>handout</svg>')
  } finally {
    if (single) rmSync(single, { recursive: true, force: true })
    if (staged) rmSync(staged, { recursive: true, force: true })
    rmSync(base, { recursive: true, force: true })
  }
})

test('student companion safety checks refuse leaked solutions, discussion blocks, presenter notes and editor markers', async () => {
  assert.doesNotThrow(() => assertCleanStudentPage('<html><body><p>Clean exercise</p></body></html>', 'hw.html'))
  assert.throws(
    () => assertCleanStudentPage('<html><body><div class="callout-solution"><p>42</p></div></body></html>', 'hw.html'),
    /contains a solution block/,
  )
  assert.throws(
    () => assertCleanStudentPage('<html><body><div class="discussion"><p>note</p></div></body></html>', 'hw.html'),
    /carries a \.discussion block/,
  )
  assert.throws(
    () => assertCleanStudentPage('<html><body><aside class="notes"><p>speaker</p></aside></body></html>', 'hw.html'),
    /carries presenter notes/,
  )

  const validHeader = '---\ntitle: HW\ntlda-classroom-server: "https://classroom.example.edu"\ntlda-classroom-assignment: "week1-homework"\n---\n'
  const cleanZip = zipSync({
    'hw/hw.qmd': new TextEncoder().encode(`${validHeader}::: {.callout-answer}\n:::\n`),
    'hw/shared/shared-code.qmd': new TextEncoder().encode('```{r}\nx <- 1\n```\n'),
  })
  assert.doesNotThrow(() => assertCleanHandoutArchive(cleanZip, 'hw-handout.zip'))

  const missingHeaderZip = zipSync({ 'hw/hw.qmd': new TextEncoder().encode('---\ntitle: HW\n---\n::: {.callout-answer}\n:::\n') })
  assert.throws(() => assertCleanHandoutArchive(missingHeaderZip, 'hw-handout.zip'), /missing submission header/)

  const invalidServerZip = zipSync({
    'hw/hw.qmd': new TextEncoder().encode('---\ntitle: HW\ntlda-classroom-server: "not-a-url"\ntlda-classroom-assignment: "week1-homework"\n---\n'),
  })
  assert.throws(() => assertCleanHandoutArchive(invalidServerZip, 'hw-handout.zip'), /invalid submission header.*http or https URL/)

  const leakedSolutionZip = zipSync({ 'hw/hw.qmd': new TextEncoder().encode(`${validHeader}::: {.callout-solution}\n42\n:::\n`) })
  assert.throws(() => assertCleanHandoutArchive(leakedSolutionZip, 'hw-handout.zip'), /a solution block/)

  const leakedMarkerZip = zipSync({ 'hw/hw.qmd': new TextEncoder().encode(`${validHeader}<!--tlda:12-->\nQuestion\n`) })
  assert.throws(() => assertCleanHandoutArchive(leakedMarkerZip, 'hw-handout.zip'), /editor source-line markers/)

  const base = mkdtempSync(join(tmpdir(), 'student-strip-test-'))
  try {
    const htmlPath = join(base, 'page.html')
    writeFileSync(htmlPath, '<html><body><div class="discussion"><p>secret</p></div><p>visible</p></body></html>')
    await stripStudentArtifacts(base, [htmlPath], 'homework/hw.qmd')
    const stripped = readFileSync(htmlPath, 'utf8')
    assert.doesNotMatch(stripped, /secret/)
    assert.match(stripped, /visible/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

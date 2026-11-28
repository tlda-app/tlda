import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import {
  generateClassroomFixture,
  renderHomeworkVariants,
  stageRenderedVariantAssets,
} from './helpers/classroom-fixture.mjs'
import { copyClassroomFiles } from '../cli/lib/classroom-render.mjs'


function tempDir(stem) {
  return fs.mkdtempSync(path.join(os.tmpdir(), stem))
}

test('root-level classroom variants carry nested Quarto assets with isolated names', () => {
  const root = tempDir('tlda-classroom-assets-')
  const inputDir = path.join(root, 'homework')
  const bookDir = path.join(root, '_book')
  try {
    fs.mkdirSync(path.join(inputDir, 'homework_files', 'figure-html'), { recursive: true })
    fs.mkdirSync(path.join(bookDir, 'site_libs'), { recursive: true })
    fs.writeFileSync(path.join(inputDir, 'homework_files', 'figure-html', 'plot.png'), 'plot')
    const renderedPath = path.join(bookDir, 'hw1-solution.html')
    fs.writeFileSync(renderedPath, '<link href="../site_libs/style.css"><script src="../../../site_libs/quarto.js"></script><a href="../../../chapter.html">Chapter</a><img src="homework_files/figure-html/plot.png?v=1">')

    stageRenderedVariantAssets({
      fixtureDir: root,
      inputFile: 'homework/homework.qmd',
      renderedPath,
      outputFile: 'hw1-solution.html',
    })

    assert.equal(fs.readFileSync(renderedPath, 'utf8'), '<link href="site_libs/style.css"><script src="site_libs/quarto.js"></script><a href="../../../chapter.html">Chapter</a><img src="hw1-solution_files/figure-html/plot.png?v=1">')
    assert.equal(fs.readFileSync(path.join(bookDir, 'hw1-solution_files', 'figure-html', 'plot.png'), 'utf8'), 'plot')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('figures knitr cache left beside the source are staged into the book output', () => {
  const root = tempDir('tlda-classroom-cached-figures-')
  const bookDir = path.join(root, '_book')
  try {
    fs.mkdirSync(path.join(root, 'x_files', 'figure-html'), { recursive: true })
    fs.mkdirSync(bookDir, { recursive: true })
    fs.writeFileSync(path.join(root, 'x_files', 'figure-html', 'a.png'), 'figure')
    const renderedPath = path.join(bookDir, 'x.html')
    fs.writeFileSync(renderedPath, '<img src="x_files/figure-html/a.png">')

    stageRenderedVariantAssets({ fixtureDir: root, inputFile: 'x.qmd', renderedPath, outputFile: 'v-solution.html' })

    assert.equal(fs.readFileSync(renderedPath, 'utf8'), '<img src="v-solution_files/figure-html/a.png">')
    assert.equal(fs.readFileSync(path.join(bookDir, 'v-solution_files', 'figure-html', 'a.png'), 'utf8'), 'figure')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a classroom fixture is generated from any Quarto book with its own tooling', () => {
  const source = tempDir('tlda-classroom-fixture-source-')
  const dir = tempDir('tlda-classroom-fixture-')
  try {
    // Only what this path reads: the book config, the homework, the file it
    // includes, and the named handout generator (staged, never run here).
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Sample Course\n  chapters:\n    - index.qmd\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '---\ntitle: HW1\n---\n\n{{< include shared-preamble.qmd >}}\n')
    fs.writeFileSync(path.join(source, 'homework/shared-preamble.qmd'), 'Shared preamble.\n')
    fs.writeFileSync(path.join(source, 'bin/make-handout.py'), '# handout generator\n')
    const fixture = generateClassroomFixture({ sourceRoot: source, outDir: dir, handoutGenerator: 'bin/make-handout.py' })
    assert.equal(fixture.sourceRoot, source)
    assert.equal(fixture.homeworkPath, 'homework/hw1.qmd')
    assert.equal(fixture.title, 'Sample Course')
    assert.equal(fs.existsSync(path.join(dir, fixture.homeworkPath)), true)
    // The include closure follows the source, not a list of known filenames.
    assert.equal(fs.existsSync(path.join(dir, 'homework/shared-preamble.qmd')), true)
    assert.equal(fs.existsSync(path.join(dir, fixture.handoutGenerator)), true)

    const quarto = YAML.parse(fs.readFileSync(path.join(dir, '_quarto.yml'), 'utf8'))
    assert.deepEqual(quarto.book.chapters, ['index.qmd', 'homework/hw1.qmd'])
    assert.equal(quarto.book.title, 'Sample Course')
    // No filter is enabled that the course does not have.
    assert.deepEqual(quarto.format.html.filters, [])
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('setup stages the data an included document reads in a chunk the homework build does not evaluate', () => {
  const source = tempDir('tlda-classroom-handout-data-source-')
  const dir = tempDir('tlda-classroom-handout-data-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, 'data'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '---\ntitle: HW1\n---\n\n{{< include counties.qmd >}}\n')
    // The chunk is evaluated in the handout and the chapter, not in the
    // homework build, so nothing about the homework render reads the CSV.
    fs.writeFileSync(path.join(source, 'homework/counties.qmd'),
      '```{r}\n#| eval: !expr "!course_homework"\ncounties = read.csv("../data/county_info.csv")\n```\n')
    fs.writeFileSync(path.join(source, 'data/county_info.csv'), 'county,population\nA,1\n')
    fs.writeFileSync(path.join(source, 'data/unreferenced.csv'), 'x\n1\n')

    const fixture = generateClassroomFixture({ sourceRoot: source, outDir: dir })

    assert.ok(fixture.copiedFiles.includes(path.join('data', 'county_info.csv')), `copied: ${fixture.copiedFiles.join(', ')}`)
    assert.equal(fs.readFileSync(path.join(dir, 'data/county_info.csv'), 'utf8'), 'county,population\nA,1\n')
    assert.equal(fs.existsSync(path.join(dir, 'data/unreferenced.csv')), false)
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const [label, reference, linkPath] of [
  ['an image', '![map](figs/map.png)\n', 'homework/figs/map.png'],
  ['an R read', '```{r}\nx = read.csv("../data/outside.csv")\n```\n', 'data/outside.csv'],
]) {
  test(`setup refuses ${label} that a course link resolves outside the course`, () => {
    const source = tempDir('tlda-classroom-link-escape-source-')
    const outside = tempDir('tlda-classroom-link-escape-outside-')
    const dir = tempDir('tlda-classroom-link-escape-')
    try {
      for (const directory of ['homework', path.dirname(linkPath)]) fs.mkdirSync(path.join(source, directory), { recursive: true })
      fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
      fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), `# HW1\n\n${reference}`)
      fs.writeFileSync(path.join(outside, 'private.bin'), 'outside bytes')
      fs.symlinkSync(path.join(outside, 'private.bin'), path.join(source, linkPath))

      assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: dir }),
        new RegExp(`handout reference escapes the source root through a link: ${linkPath.replace(/[./]/g, '\\$&')}`))
      assert.equal(fs.existsSync(path.join(dir, linkPath)), false)
    } finally {
      for (const root of [source, outside, dir]) fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('setup stages what a configured pre-render script reads beside itself', () => {
  const source = tempDir('tlda-classroom-hook-read-source-')
  const dir = tempDir('tlda-classroom-hook-read-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, 'bin'), { recursive: true })
    fs.mkdirSync(path.join(source, 'katex-assets'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\n  pre-render:\n    - node bin/check-macros-defined.mjs --book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    // The server build runs this check on any project that has it, so what it
    // reads must travel with it.
    fs.writeFileSync(path.join(source, 'bin/check-macros-defined.mjs'),
      "import { readFileSync } from 'node:fs'\nimport { fileURLToPath } from 'node:url'\nconst macros = readFileSync(fileURLToPath(new URL('../katex-assets/macros.js', import.meta.url)), 'utf8')\n")
    fs.writeFileSync(path.join(source, 'katex-assets/macros.js'), 'window.macros = {}\n')

    const fixture = generateClassroomFixture({ sourceRoot: source, outDir: dir })

    assert.ok(fixture.copiedFiles.includes(path.join('bin', 'check-macros-defined.mjs')), `copied: ${fixture.copiedFiles.join(', ')}`)
    assert.ok(fixture.copiedFiles.includes(path.join('katex-assets', 'macros.js')), `copied: ${fixture.copiedFiles.join(', ')}`)
    assert.equal(fs.readFileSync(path.join(dir, 'katex-assets/macros.js'), 'utf8'), 'window.macros = {}\n')
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a course with no tooling at all still produces a fixture', () => {
  const source = tempDir('tlda-classroom-bare-source-')
  const dir = tempDir('tlda-classroom-bare-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    const fixture = generateClassroomFixture({ sourceRoot: source, outDir: dir })
    assert.equal(fixture.handoutGenerator, null)
    assert.deepEqual(fixture.extensions, [])
    const quarto = YAML.parse(fs.readFileSync(path.join(dir, '_quarto.yml'), 'utf8'))
    assert.deepEqual(quarto.format.html.filters, [])
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

for (const [resource, target, reason] of [
  ['data', null, /literal project file/],
  ['data/*.csv', null, /literal project file/],
  ['../outside.csv', null, /escapes the source root/],
  ['linked.csv', 'outside', /escapes the source root/],
  ['homework/starter.R', 'master', /authored master or solution/],
  ['homework/starter.R', 'solution', /contains solution blocks/],
]) {
  test(`setup resource staging refuses ${resource}${target ? ` (${target} alias)` : ''}`, () => {
    const root = tempDir('tlda-resource-staging-')
    const source = path.join(root, 'source'), out = path.join(root, 'out')
    try {
      fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
      fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
      fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify({ project: { type: 'book', resources: [resource] }, book: { chapters: ['homework/hw1.qmd'] } }))
      fs.mkdirSync(path.join(source, 'data'), { recursive: true })
      if (target) {
        const actual = target === 'outside' ? path.join(root, 'outside.csv')
          : target === 'master' ? path.join(source, 'homework/hw1.qmd') : path.join(source, 'data/private.qmd')
        if (target !== 'master') fs.writeFileSync(actual, '::: {.callout-solution}\nprivate answer\n:::\n')
        fs.symlinkSync(actual, path.join(source, resource))
      }
      assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out }), reason)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

for (const [label, intermediate, target, bytes] of [
  ['intermediate solution file', 'solutions.R', 'data/private.R', 'print("private answer")\n'],
  ['intermediate solution directory', 'solutions/starter.R', 'data/private.R', 'print("private answer")\n'],
  ['intermediate document containing solutions', 'notes.qmd', 'data/private.R', '::: {.callout-solution}\nprivate answer\n:::\n'],
]) {
  test(`setup resource staging refuses ${label} before flattening links`, () => {
    const root = tempDir('tlda-resource-chain-')
    const source = path.join(root, 'source'), out = path.join(root, 'out')
    try {
      fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
      fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
      fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify({ project: { type: 'book', resources: ['homework/starter.R'] }, book: { chapters: ['homework/hw1.qmd'] } }))
      fs.mkdirSync(path.dirname(path.join(source, intermediate)), { recursive: true })
      fs.mkdirSync(path.join(source, 'data'), { recursive: true })
      fs.writeFileSync(path.join(source, target), bytes)
      fs.symlinkSync(path.relative(path.dirname(path.join(source, intermediate)), path.join(source, target)), path.join(source, intermediate))
      fs.symlinkSync(`../${intermediate}`, path.join(source, 'homework/starter.R'))
      assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out }),
        label.includes('containing') ? /contains solution blocks/ : /authored master or solution/)
      assert.equal(fs.existsSync(path.join(out, 'homework/starter.R')), false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('setup resource staging refuses an intermediate solution directory link', () => {
  const root = tempDir('tlda-resource-directory-chain-')
  const source = path.join(root, 'source'), out = path.join(root, 'out')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify({ project: { type: 'book', resources: ['homework/assets/starter.R'] }, book: { chapters: ['homework/hw1.qmd'] } }))
    fs.mkdirSync(path.join(source, 'data'), { recursive: true })
    fs.writeFileSync(path.join(source, 'data/starter.R'), 'print("private answer")\n')
    fs.symlinkSync('data', path.join(source, 'solutions'))
    fs.symlinkSync('solutions', path.join(source, 'alias'))
    fs.symlinkSync('../alias', path.join(source, 'homework/assets'))
    assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out }), /authored master or solution/)
    assert.equal(fs.existsSync(path.join(out, 'homework/assets/starter.R')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('setup resource staging keeps safe link chains and directory aliases', () => {
  const root = tempDir('tlda-resource-safe-chain-')
  const source = path.join(root, 'source'), out = path.join(root, 'out')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify({ project: { type: 'book', resources: ['./homework/starter.R', './homework/data/example.csv', './data/example.csv'] }, book: { chapters: ['homework/hw1.qmd'] } }))
    fs.mkdirSync(path.join(source, 'data'), { recursive: true })
    fs.writeFileSync(path.join(source, 'data/student.R'), 'print("student starter")\n')
    fs.writeFileSync(path.join(source, 'data/example.csv'), 'x\n1\n')
    fs.symlinkSync(path.join(source, 'data/student.R'), path.join(source, 'intermediate.R'))
    fs.symlinkSync('../intermediate.R', path.join(source, 'homework/starter.R'))
    fs.symlinkSync('../data', path.join(source, 'homework/data'))
    const staged = generateClassroomFixture({ sourceRoot: source, outDir: out })
    const linked = path.join(root, 'linked-source')
    // Setup enumerates the staged tree with these normalized names before
    // linking it. A declared ./ spelling must select the same actual file.
    copyClassroomFiles(out, linked, file => staged.copiedFiles.includes(file))
    for (const [file, target] of [['homework/starter.R', 'data/student.R'], ['homework/data/example.csv', 'data/example.csv'], ['data/example.csv', 'data/example.csv']]) {
      assert.deepEqual(fs.readFileSync(path.join(linked, file)), fs.readFileSync(path.join(source, target)))
      assert.ok(staged.copiedFiles.includes(file), `${file} matches setup's enumerated source path`)
      assert.deepEqual(fs.readFileSync(path.join(out, file)), fs.readFileSync(path.join(source, target)))
      assert.equal(fs.lstatSync(path.join(out, file)).isSymbolicLink(), false)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('declared book filters carry once even when the solution filter is also supplied explicitly', () => {
  const source = tempDir('tlda-classroom-carry-source-')
  const dir = tempDir('tlda-classroom-carry-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, '_extensions', 'image-toggle'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), [
      'project:',
      '  type: book',
      'book:',
      '  title: Carry Course',
      '  chapters:',
      '    - index.qmd',
      '    - homework/hw1.qmd',
      'format:',
      '  live-html:',
      '    filters:',
      '      - image-toggle',
      '      - homework/handout-download.lua',
      '',
    ].join('\n'))
    fs.writeFileSync(path.join(source, 'index.qmd'), '---\ntitle: Carry Course\n---\n')
    fs.writeFileSync(path.join(source, 'homework', '_metadata.yml'), [
      'format:',
      '  html:',
      '    filters:',
      '      - ../_extensions/image-toggle/image-toggle.lua',
      '      - handout-download.lua',
      '      - solution-callout.lua',
      '',
    ].join('\n'))
    const master = '---\ntitle: HW1\ntlda-classroom-server: "https://old.example"\ntlda-classroom-assignment: "old-assignment"\n---\n\nBody\n'
    fs.writeFileSync(path.join(source, 'homework', 'hw1.qmd'), master)
    fs.writeFileSync(path.join(source, 'homework', 'handout-download.lua'), '-- download\n')
    fs.writeFileSync(path.join(source, 'homework', 'solution-callout.lua'), '-- callout\n')
    fs.writeFileSync(path.join(source, '_extensions', 'image-toggle', 'image-toggle.lua'), '-- toggle\n')

    const fixture = generateClassroomFixture({
      sourceRoot: source,
      outDir: dir,
      solutionFilter: 'homework/solution-callout.lua',
      routing: { server: 'https://new.example', assignmentId: 'new-assignment' },
    })
    // One filter declared at two layers runs once: the shortname keeps its
    // declared spelling and its extension directory is staged for Quarto's
    // own resolver; the path entries carry as fixture-relative files.
    assert.deepEqual(fixture.carriedFilters, [
      'image-toggle',
      'homework/handout-download.lua',
      'homework/solution-callout.lua',
    ])
    assert.equal(fs.existsSync(path.join(dir, '_extensions', 'image-toggle', 'image-toggle.lua')), true)
    assert.equal(fs.existsSync(path.join(dir, 'homework', 'handout-download.lua')), true)
    assert.equal(fs.existsSync(path.join(dir, 'homework', 'solution-callout.lua')), true)
    const quarto = YAML.parse(fs.readFileSync(path.join(dir, '_quarto.yml'), 'utf8'))
    assert.deepEqual(quarto.format.html.filters, fixture.carriedFilters)

    // The derived master names the new recipient; the source keeps its own.
    const derived = fs.readFileSync(path.join(dir, 'homework', 'hw1.qmd'), 'utf8')
    assert.match(derived, /tlda-classroom-server: "https:\/\/new\.example"/)
    assert.match(derived, /tlda-classroom-assignment: "new-assignment"/)
    assert.equal(fs.readFileSync(path.join(source, 'homework', 'hw1.qmd'), 'utf8'), master)
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('named tooling that is not there is named in the error, not copied silently', () => {
  const source = tempDir('tlda-classroom-missing-source-')
  const dir = tempDir('tlda-classroom-missing-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    assert.throws(
      () => generateClassroomFixture({ sourceRoot: source, outDir: dir, handoutGenerator: 'bin/nope.py' }),
      /--handout-generator bin\/nope\.py does not exist/,
    )
    assert.throws(
      () => generateClassroomFixture({ sourceRoot: source, outDir: dir, extensions: ['no-such-extension'] }),
      /--extension not found/,
    )
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a source root is required — there is no default course', () => {
  assert.throws(() => generateClassroomFixture({ outDir: tempDir('tlda-classroom-noroot-') }), /sourceRoot is required/)
})

test('rendering refuses to produce a handout with no generator to strip solutions', async () => {
  await assert.rejects(
    // Refused before the source root is read, so it can be empty.
    renderHomeworkVariants({ sourceRoot: tempDir('tlda-classroom-nogen-source-'), outDir: tempDir('tlda-classroom-nogen-') }),
    /handout generator is required/,
  )
})

test('fixture generation is deterministic for the same source tree', () => {
  const source = tempDir('tlda-classroom-same-source-')
  const first = tempDir('tlda-classroom-a-')
  const second = tempDir('tlda-classroom-b-')
  try {
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n\n{{< include shared-preamble.qmd >}}\n')
    fs.writeFileSync(path.join(source, 'homework/shared-preamble.qmd'), 'Shared preamble.\n')
    fs.writeFileSync(path.join(source, 'bin/make-handout.py'), '# handout generator\n')
    const a = generateClassroomFixture({ sourceRoot: source, outDir: first, handoutGenerator: 'bin/make-handout.py' })
    const b = generateClassroomFixture({ sourceRoot: source, outDir: second, handoutGenerator: 'bin/make-handout.py' })
    assert.deepEqual(a.copiedFiles, b.copiedFiles)
    assert.equal(
      fs.readFileSync(path.join(first, '_quarto.yml'), 'utf8'),
      fs.readFileSync(path.join(second, '_quarto.yml'), 'utf8'),
    )
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(first, { recursive: true, force: true })
    fs.rmSync(second, { recursive: true, force: true })
  }
})

test('a symlinked include directory stages every name the build resolves an include through', () => {
  // The course's real layout: `chapters/shared` is a symlink to `../shared`, a chapter
  // includes `shared/shared-code.qmd`, and that file includes `/shared/shared-style.qmd`.
  // A build that renders the chapter as a single document resolves the second include
  // against the chapter's own directory, i.e. `chapters/shared/shared-style.qmd`.
  const course = tempDir('tlda-classroom-links-course-')
  const dir = tempDir('tlda-classroom-links-')
  try {
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(course, file)), { recursive: true }); fs.writeFileSync(path.join(course, file), text) }
    write('_quarto.yml', 'project:\n  type: book\nbook:\n  title: Linked\n  chapters:\n    - index.qmd\n    - chapters/c.qmd\n')
    write('index.qmd', '# Index\n')
    write('shared/shared-code.qmd', 'Code.\n\n{{< include /shared/shared-style.qmd >}}\n')
    write('shared/shared-style.qmd', 'Style.\n')
    write('chapters/c.qmd', '# C\n\n{{< include shared/shared-code.qmd >}}\n')
    fs.symlinkSync('../shared', path.join(course, 'chapters/shared'))

    const fixture = generateClassroomFixture({ sourceRoot: course, outDir: dir, homeworkPath: 'chapters/c.qmd' })
    for (const staged of ['chapters/shared/shared-code.qmd', 'chapters/shared/shared-style.qmd', 'shared/shared-code.qmd', 'shared/shared-style.qmd']) {
      assert.ok(fs.existsSync(path.join(dir, staged)), `${staged} is staged`)
      assert.ok(fixture.copiedFiles.includes(staged), `${staged} is in the fixture's file list`)
      assert.equal(fs.lstatSync(path.join(dir, staged)).isSymbolicLink(), false, `${staged} carries bytes, not a link`)
    }
    // The build's single-document render of the chapter, with no project file above it,
    // is the one that failed: "could not find .../chapters/shared/shared-style.qmd".
    fs.rmSync(path.join(dir, '_quarto.yml'))
    const rendered = spawnSync('quarto', ['render', 'chapters/c.qmd', '--no-execute'], { cwd: dir, encoding: 'utf8' })
    assert.equal(rendered.status, 0, `${rendered.stdout}${rendered.stderr}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(course, { recursive: true, force: true })
  }
})

test('a directory link beside a staged support file is staged with the target content it names', () => {
  // The course's HW6 layout: `homework/data` is a symlink to `../data`, and
  // `homework/turnout-starter.R` reads `data/x.csv` from its own directory. It runs from the
  // course checkout and must run from the staged tree too, from `homework/`.
  const course = tempDir('tlda-classroom-dirlink-course-')
  const outside = tempDir('tlda-classroom-dirlink-outside-')
  const dir = tempDir('tlda-classroom-dirlink-')
  try {
    const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(course, file)), { recursive: true }); fs.writeFileSync(path.join(course, file), text) }
    write('_quarto.yml', 'project:\n  type: book\nbook:\n  title: Linked\n  chapters:\n    - index.qmd\n    - homework/hw.qmd\n')
    write('index.qmd', '# Index\n')
    write('homework/hw.qmd', '# HW\n')
    write('homework/starter.R', 'x = read.csv("data/numbers.csv")\nquit(status = if (nrow(x) == 2) 0 else 1)\n')
    write('data/numbers.csv', 'a\n1\n2\n')
    write('data/unrequested.csv', 'b\n1\n')
    fs.writeFileSync(path.join(outside, 'secret.csv'), 'no\n')
    fs.symlinkSync('../data', path.join(course, 'homework/data'))
    fs.symlinkSync(outside, path.join(course, 'homework/escape'))
    fs.symlinkSync('../nowhere', path.join(course, 'homework/dangling'))

    const fixture = generateClassroomFixture({
      sourceRoot: course, outDir: dir, homeworkPath: 'homework/hw.qmd',
      supportFiles: ['homework/starter.R', 'data/numbers.csv'],
    })
    assert.ok(fs.existsSync(path.join(dir, 'homework/data/numbers.csv')), 'the file is staged under the link name')
    assert.ok(fixture.copiedFiles.includes('homework/data/numbers.csv'))
    assert.equal(fs.lstatSync(path.join(dir, 'homework/data')).isSymbolicLink(), false, 'bytes, not a link')
    // Only what was already staged under the target, and nothing from outside the course.
    assert.equal(fs.existsSync(path.join(dir, 'homework/data/unrequested.csv')), false)
    assert.equal(fs.existsSync(path.join(dir, 'homework/escape')), false)
    assert.equal(fs.existsSync(path.join(dir, 'homework/dangling')), false)
    const ran = spawnSync('Rscript', ['starter.R'], { cwd: path.join(dir, 'homework'), encoding: 'utf8' })
    if (!ran.error) assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`)
  } finally {
    for (const d of [dir, course, outside]) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('a filter inside an extension carries the files it loads, as the course config references them', () => {
  const source = tempDir('tlda-classroom-extension-source-')
  const dir = tempDir('tlda-classroom-extension-')
  try {
    // The filter is named by path, not by --extension: setup must still carry
    // the script the filter loads from its extension directory.
    fs.mkdirSync(path.join(source, 'homework'), { recursive: true })
    fs.mkdirSync(path.join(source, '_extensions', 'drawable-tldraw'), { recursive: true })
    fs.writeFileSync(path.join(source, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - homework/hw1.qmd\nformat:\n  html:\n    filters:\n      - _extensions/drawable-tldraw/drawable.lua\n')
    fs.writeFileSync(path.join(source, 'homework/hw1.qmd'), '# HW1\n')
    fs.writeFileSync(path.join(source, '_extensions/drawable-tldraw/_extension.yml'), 'title: drawable\ncontributes:\n  filters:\n    - drawable.lua\n')
    fs.writeFileSync(path.join(source, '_extensions/drawable-tldraw/drawable.lua'), '-- loads drawable.js beside it\n')
    fs.writeFileSync(path.join(source, '_extensions/drawable-tldraw/drawable.js'), '// drawable\n')
    const fixture = generateClassroomFixture({ sourceRoot: source, outDir: dir })
    for (const file of ['_extensions/drawable-tldraw/drawable.lua', '_extensions/drawable-tldraw/drawable.js']) {
      assert.ok(fixture.copiedFiles.includes(file), `${file} is collected`)
      assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), fs.readFileSync(path.join(source, file), 'utf8'))
    }
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

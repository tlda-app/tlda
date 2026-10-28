import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import {
  copyRenderedVariantProject,
  generateClassroomFixture,
  renderHomeworkVariants,
  stageRenderedVariantAssets,
} from './helpers/classroom-fixture.mjs'
import { copyClassroomFiles } from '../cli/lib/classroom-render.mjs'

// A course of its own, sharing no tooling with any other. Setup that only works
// against one particular course passes nothing here.
const COURSE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/classroom-course')
const TOOLING = {
  handoutGenerator: 'bin/make-handout.py',
  solutionFilter: 'homework/solution-callout.lua',
}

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
  const dir = tempDir('tlda-classroom-fixture-')
  try {
    const fixture = generateClassroomFixture({ sourceRoot: COURSE, outDir: dir, ...TOOLING })
    assert.equal(fixture.sourceRoot, COURSE)
    assert.equal(fixture.homeworkPath, 'homework/hw1.qmd')
    assert.equal(fixture.title, 'Sample Course')
    assert.equal(fs.existsSync(path.join(dir, fixture.homeworkPath)), true)
    // The include closure follows the source, not a list of known filenames.
    assert.equal(fs.existsSync(path.join(dir, 'homework/shared-preamble.qmd')), true)
    assert.equal(fs.existsSync(path.join(dir, fixture.handoutGenerator)), true)
    assert.equal(fs.existsSync(path.join(dir, fixture.solutionFilter)), true)

    const quarto = YAML.parse(fs.readFileSync(path.join(dir, '_quarto.yml'), 'utf8'))
    assert.deepEqual(quarto.book.chapters, ['index.qmd', 'homework/hw1.qmd'])
    assert.equal(quarto.book.title, 'Sample Course')
    // No extension is enabled that the course does not have.
    assert.deepEqual(quarto.format.html.filters, ['homework/solution-callout.lua'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a course with no tooling at all still produces a fixture', () => {
  const dir = tempDir('tlda-classroom-bare-')
  try {
    const fixture = generateClassroomFixture({ sourceRoot: COURSE, outDir: dir })
    assert.equal(fixture.handoutGenerator, null)
    assert.deepEqual(fixture.extensions, [])
    const quarto = YAML.parse(fs.readFileSync(path.join(dir, '_quarto.yml'), 'utf8'))
    assert.deepEqual(quarto.format.html.filters, [])
  } finally {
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
      fs.cpSync(COURSE, source, { recursive: true })
      const config = YAML.parse(fs.readFileSync(path.join(source, '_quarto.yml'), 'utf8'))
      config.project.resources = [resource]
      fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify(config))
      fs.mkdirSync(path.join(source, 'data'), { recursive: true })
      if (target) {
        const actual = target === 'outside' ? path.join(root, 'outside.csv')
          : target === 'master' ? path.join(source, 'homework/hw1.qmd') : path.join(source, 'data/private.qmd')
        if (target !== 'master') fs.writeFileSync(actual, '::: {.callout-solution}\nprivate answer\n:::\n')
        fs.symlinkSync(actual, path.join(source, resource))
      }
      assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out, ...TOOLING }), reason)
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
      fs.cpSync(COURSE, source, { recursive: true })
      const config = YAML.parse(fs.readFileSync(path.join(source, '_quarto.yml'), 'utf8'))
      config.project.resources = ['homework/starter.R']
      fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify(config))
      fs.mkdirSync(path.dirname(path.join(source, intermediate)), { recursive: true })
      fs.mkdirSync(path.join(source, 'data'), { recursive: true })
      fs.writeFileSync(path.join(source, target), bytes)
      fs.symlinkSync(path.relative(path.dirname(path.join(source, intermediate)), path.join(source, target)), path.join(source, intermediate))
      fs.symlinkSync(`../${intermediate}`, path.join(source, 'homework/starter.R'))
      assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out, ...TOOLING }),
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
    fs.cpSync(COURSE, source, { recursive: true })
    const config = YAML.parse(fs.readFileSync(path.join(source, '_quarto.yml'), 'utf8'))
    config.project.resources = ['homework/assets/starter.R']
    fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify(config))
    fs.mkdirSync(path.join(source, 'data'), { recursive: true })
    fs.writeFileSync(path.join(source, 'data/starter.R'), 'print("private answer")\n')
    fs.symlinkSync('data', path.join(source, 'solutions'))
    fs.symlinkSync('solutions', path.join(source, 'alias'))
    fs.symlinkSync('../alias', path.join(source, 'homework/assets'))
    assert.throws(() => generateClassroomFixture({ sourceRoot: source, outDir: out, ...TOOLING }), /authored master or solution/)
    assert.equal(fs.existsSync(path.join(out, 'homework/assets/starter.R')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('setup resource staging keeps safe link chains and directory aliases', () => {
  const root = tempDir('tlda-resource-safe-chain-')
  const source = path.join(root, 'source'), out = path.join(root, 'out')
  try {
    fs.cpSync(COURSE, source, { recursive: true })
    const config = YAML.parse(fs.readFileSync(path.join(source, '_quarto.yml'), 'utf8'))
    config.project.resources = ['./homework/starter.R', './homework/data/example.csv', './data/example.csv']
    fs.writeFileSync(path.join(source, '_quarto.yml'), YAML.stringify(config))
    fs.mkdirSync(path.join(source, 'data'), { recursive: true })
    fs.writeFileSync(path.join(source, 'data/student.R'), 'print("student starter")\n')
    fs.writeFileSync(path.join(source, 'data/example.csv'), 'x\n1\n')
    fs.symlinkSync(path.join(source, 'data/student.R'), path.join(source, 'intermediate.R'))
    fs.symlinkSync('../intermediate.R', path.join(source, 'homework/starter.R'))
    fs.symlinkSync('../data', path.join(source, 'homework/data'))
    const staged = generateClassroomFixture({ sourceRoot: source, outDir: out, ...TOOLING })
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
  const dir = tempDir('tlda-classroom-missing-')
  try {
    assert.throws(
      () => generateClassroomFixture({ sourceRoot: COURSE, outDir: dir, handoutGenerator: 'bin/nope.py' }),
      /--handout-generator bin\/nope\.py does not exist/,
    )
    assert.throws(
      () => generateClassroomFixture({ sourceRoot: COURSE, outDir: dir, extensions: ['no-such-extension'] }),
      /--extension not found/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a source root is required — there is no default course', () => {
  assert.throws(() => generateClassroomFixture({ outDir: tempDir('tlda-classroom-noroot-') }), /sourceRoot is required/)
})

test('rendering refuses to produce a handout with no generator to strip solutions', async () => {
  await assert.rejects(
    renderHomeworkVariants({ sourceRoot: COURSE, outDir: tempDir('tlda-classroom-nogen-') }),
    /handout generator is required/,
  )
})

test('handout and solution artifacts are rendered through the course transforms', async () => {
  const dir = tempDir('tlda-classroom-render-')
  const steps = []
  try {
    const rendered = await renderHomeworkVariants({
      sourceRoot: COURSE,
      outDir: dir,
      outputStem: 'hw1',
      ...TOOLING,
      onProgress: event => { if (!event.raw) steps.push(event.step) },
    })
    const handout = fs.readFileSync(rendered.handoutHtml, 'utf8')
    const solution = fs.readFileSync(rendered.solutionHtml, 'utf8')
    const handoutSource = fs.readFileSync(path.join(dir, rendered.handoutSource), 'utf8')

    assert.match(solution, /Fifty-five/)
    assert.match(solution, /<strong>Solution<\/strong>/)
    assert.match(handoutSource, /#ans-sum \.callout-answer/)
    assert.doesNotMatch(handout, /Fifty-five/)
    assert.doesNotMatch(handout, /Three and a half/)
    assert.match(handout, /ans-sum/)

    // Silence for the length of a render is the failure this reports against.
    assert.deepEqual(steps, ['fixture', 'fixture', 'solution', 'handout-source', 'handout'])

    // A variant project's search index indexes that project.
    //
    // It indexed the whole book. `search.json` is neither the other variant's
    // page nor its `_files/`, so the rule keeping those out let through an
    // index built from them — an artifact describing a document it does not
    // contain, which would be equally wrong if the absent page were a
    // bibliography. Checked over the tree rather than over the rendered page:
    // what the project carries, against what its index names.
    for (const [name, mainFile, otherFile] of [
      ['handout', rendered.handoutOutput, rendered.solutionOutput],
      ['solutions', rendered.solutionOutput, rendered.handoutOutput],
    ]) {
      const projectDir = path.join(dir, `.variant-${name}`)
      const files = new Set(copyRenderedVariantProject(path.join(dir, '_book'), projectDir, mainFile, otherFile))
      assert.ok(files.has(mainFile), `${name} project does not carry its own page`)
      assert.equal(files.has(otherFile), false, `${name} project carries the other page`)
      const index = JSON.parse(fs.readFileSync(path.join(projectDir, 'search.json'), 'utf8'))
      assert.ok(index.length > 0, `${name} index is empty`)
      for (const entry of index) {
        const href = String(entry.href).split('#')[0]
        assert.ok(files.has(href), `${name} index names a page it does not carry: ${href}`)
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture generation is deterministic for the same source tree', () => {
  const first = tempDir('tlda-classroom-a-')
  const second = tempDir('tlda-classroom-b-')
  try {
    const a = generateClassroomFixture({ sourceRoot: COURSE, outDir: first, ...TOOLING })
    const b = generateClassroomFixture({ sourceRoot: COURSE, outDir: second, ...TOOLING })
    assert.deepEqual(a.copiedFiles, b.copiedFiles)
    assert.equal(
      fs.readFileSync(path.join(first, '_quarto.yml'), 'utf8'),
      fs.readFileSync(path.join(second, '_quarto.yml'), 'utf8'),
    )
  } finally {
    fs.rmSync(first, { recursive: true, force: true })
    fs.rmSync(second, { recursive: true, force: true })
  }
})

test('eighteen synthetic solutions render once with the solution filter also declared in course metadata', async () => {
  const dir = tempDir('tlda-classroom-eighteen-')
  try {
    const sourceRoot = path.join(dir, 'source')
    // Only this tiny synthetic fixture is copied, never a user's course tree.
    fs.cpSync(COURSE, sourceRoot, { recursive: true })
    fs.appendFileSync(path.join(sourceRoot, '_quarto.yml'), '\nformat:\n  html:\n    filters:\n      - homework/solution-callout.lua\n')
    fs.writeFileSync(path.join(sourceRoot, 'homework/hw1.qmd'), [
      '---\ntitle: Synthetic eighteen problems\n---\n',
      ...Array.from({ length: 18 }, (_, i) => `::: {#exr-synthetic-${i + 1} .callout-exercise}\nProblem ${i + 1}\n:::\n\n::: {.callout-solution}\nSynthetic solution ${i + 1}\n:::\n`),
    ].join('\n'))
    const rendered = await renderHomeworkVariants({ sourceRoot, outDir: path.join(dir, 'output'), outputStem: 'eighteen', ...TOOLING })
    const solution = fs.readFileSync(rendered.solutionHtml, 'utf8')
    const handout = fs.readFileSync(rendered.handoutHtml, 'utf8')
    assert.equal((solution.match(/class="[^"]*\bcallout-exercise\b/g) ?? []).length, 18)
    assert.equal((solution.match(/class="[^"]*\bcallout-solution\b/g) ?? []).length, 18)
    assert.equal((solution.match(/<strong>Solution<\/strong>/g) ?? []).length, 18, 'each filter label appears exactly once')
    assert.equal((handout.match(/class="[^"]*\bcallout-answer\b/g) ?? []).length, 18)
    assert.doesNotMatch(handout, /Synthetic solution/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a page with math carries its KaTeX and links nothing outside the page output', async () => {
  const course = tempDir('tlda-classroom-math-course-')
  const dir = tempDir('tlda-classroom-math-')
  try {
    fs.cpSync(COURSE, course, { recursive: true })
    // The course declares the katex method and no directory: Quarto's default
    // for that is a CDN link at katex@latest.
    const quartoPath = path.join(course, '_quarto.yml')
    const quarto = YAML.parse(fs.readFileSync(quartoPath, 'utf8'))
    quarto.format = { 'live-html': { 'html-math-method': 'katex', 'include-in-header': { text: '<script>window.courseMacros = true</script>' } } }
    fs.writeFileSync(quartoPath, YAML.stringify(quarto))
    fs.writeFileSync(path.join(course, 'homework/_metadata.yml'), 'format:\n  html:\n    callout-appearance: simple\n')
    const homework = path.join(course, 'homework/hw1.qmd')
    fs.appendFileSync(homework, '\n\nThe mean is $\\bar{x} = \\frac{1}{n}\\sum_i x_i$.\n')

    const rendered = await renderHomeworkVariants({ sourceRoot: course, outDir: dir, outputStem: 'hw1', ...TOOLING })
    for (const page of [rendered.handoutHtml, rendered.solutionHtml]) {
      const html = fs.readFileSync(page, 'utf8')
      assert.match(html, /class="math/, `${path.basename(page)} has no math`)
      assert.deepEqual(html.match(/(?:src|href)=["']https?:[^"']*/g) ?? [], [], `${path.basename(page)} links an outside origin`)
      assert.doesNotMatch(html, /katex@latest/)
      const css = html.match(/href=["']([^"']*katex\.min\.css)["']/)?.[1]
      assert.ok(css, `${path.basename(page)} names no KaTeX stylesheet`)
      assert.ok(fs.existsSync(path.join(path.dirname(page), css)), `${css} is not beside the page`)
      assert.ok(fs.existsSync(path.join(path.dirname(page), path.dirname(css), 'fonts')), 'KaTeX fonts are not carried')
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(course, { recursive: true, force: true })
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

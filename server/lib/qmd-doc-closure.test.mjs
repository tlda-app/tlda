import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'

import { DocClosureError, computeDocClosure, materializeDocClosure } from './qmd-doc-closure.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'

function write(root, rel, content) {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
}

// A miniature course with one chapter: book config, includes through links,
// chunk data literals, and every extension layout.
function fixtureChapterCourse() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-closure-'))
  write(root, '_quarto_book.yml', [
    'project:',
    '  type: tlda',
    '  pre-render:',
    '    - bin/handouts.py',
    'filters:',
    '  - image-toggle',
    'book:',
    '  title: Course',
    '  chapters:',
    '    - index.qmd',
    '    - chapters/talk.qmd',
    'format:',
    '  live-html:',
    '    theme: ["class.scss"]',
    '    filters:',
    '      - image-toggle',
    '      - _extensions/drawable-tldraw/drawable.lua',
    '      - homework/note.lua',
    '    html-math-method:',
    '      method: katex',
    '      url: katex-assets/dist/',
    'knitr:',
    '  opts_chunk:',
    '    dev: svglite',
    'execute:',
    '  echo: false',
    '  freeze: auto',
    '',
  ].join('\n'))
  symlinkSync('_quarto_book.yml', join(root, '_quarto.yml'))
  write(root, 'index.qmd', '# Index\n')
  write(root, 'chapters/talk.qmd', [
    '---',
    'title: Talk',
    '---',
    '',
    '{{< include shared-code.qmd >}}',
    '',
    '[syllabus](../index.qmd)',
    '',
    '[data](talk-data.zip)',
    '',
    '```{r}',
    'rows = read.csv("data/rows.csv")',
    'maybe = read.csv("data/guarded.csv")',
    '```',
    '',
  ].join('\n'))
  write(root, 'shared/shared-code.qmd', 'setup include\n')
  symlinkSync('../shared/shared-code.qmd', join(root, 'chapters', 'shared-code.qmd'))
  write(root, 'chapters/talk-data.zip', 'fake-zip-bytes')
  mkdirSync(join(root, 'data'), { recursive: true })
  write(root, 'data/rows.csv', 'a,b\n1,2\n')
  symlinkSync('../data', join(root, 'chapters', 'data'))
  write(root, 'class.scss', 'body { color: red; }\n')
  write(root, 'homework/note.lua', '-- note filter\n')
  write(root, 'katex-assets/dist/katex.min.css', '/* css */\n')
  mkdirSync(join(root, '_extensions', 'image-toggle'), { recursive: true })
  write(root, '_extensions/image-toggle/_extension.yml', 'title: image-toggle\n')
  write(root, '_extensions/image-toggle/image-toggle.lua', '-- toggle\n')
  mkdirSync(join(root, '_extensions', 'drawable-tldraw'), { recursive: true })
  write(root, '_extensions/drawable-tldraw/_extension.yml', 'title: drawable\n')
  write(root, '_extensions/drawable-tldraw/drawable.lua', '-- uses "drawable.js"\n')
  write(root, '_extensions/drawable-tldraw/drawable.js', '// runtime\n')
  mkdirSync(join(root, '_extensions', 'r-wasm', 'live'), { recursive: true })
  write(root, '_extensions/r-wasm/live/_extension.yml', 'title: live\n')
  write(root, '_extensions/r-wasm/live/live.lua', '-- live filter\n')
  write(root, 'chapters/talk.html', '<!-- stale render -->\n')
  mkdirSync(join(root, 'chapters', 'talk_files'), { recursive: true })
  write(root, 'chapters/talk_files/plot.png', 'stale\n')
  return root
}

test('chapter closure follows content, book config, and extensions', async () => {
  const root = fixtureChapterCourse()
  try {
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.equal(closure.kind, 'chapter')
    assert.deepEqual(closure.files, [
      '_extensions/drawable-tldraw/_extension.yml',
      '_extensions/drawable-tldraw/drawable.js',
      '_extensions/drawable-tldraw/drawable.lua',
      '_extensions/image-toggle/_extension.yml',
      '_extensions/image-toggle/image-toggle.lua',
      '_extensions/r-wasm/live/_extension.yml',
      '_extensions/r-wasm/live/live.lua',
      'chapters/data/rows.csv',
      'chapters/shared-code.qmd',
      'chapters/talk-data.zip',
      'chapters/talk.qmd',
      'class.scss',
      'homework/note.lua',
      'katex-assets/dist/katex.min.css',
    ])
    // The linked chapter is not part of a standalone document.
    assert.ok(!closure.files.includes('index.qmd'))
    // Render output never travels.
    for (const file of closure.files) {
      assert.ok(!file.endsWith('.html'), file)
      assert.ok(!file.includes('_files'), file)
    }
    // A path filter inside an extension pulls the whole extension directory.
    assert.ok(closure.files.includes('_extensions/drawable-tldraw/drawable.js'))
    // The guarded-missing chunk literal warns instead of failing.
    assert.equal(closure.warnings.length, 1)
    assert.match(closure.warnings[0], /guarded\.csv/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('chapter standalone config carries render inputs, not the book list', async () => {
  const root = fixtureChapterCourse()
  try {
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.equal(closure.quartoYml.mode, 'generated')
    const text = closure.quartoYml.text
    assert.match(text, /type: default/)
    assert.match(text, /render:\n\s+- chapters\/talk\.qmd/)
    assert.match(text, /live-html:/)
    assert.match(text, /image-toggle/)
    assert.match(text, /freeze: auto/)
    assert.doesNotMatch(text, /pre-render/)
    assert.doesNotMatch(text, /book:/)
    assert.doesNotMatch(text, /type: tlda/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function fixtureDeckCourse() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-closure-'))
  write(root, '_quarto-slides.yml', [
    'project:',
    '  type: default',
    '  render:',
    '    - decks/talk-slides.qmd',
    'format:',
    '  acme/live-revealjs:',
    '    html-math-method: katex',
    '',
  ].join('\n'))
  write(root, 'decks/_metadata.yml', [
    'format:',
    '  acme/live-revealjs:',
    '    theme: [default, "../class.scss"]',
    '    filters:',
    '      - svgzoom',
    '      - ../homework/custom-callout.lua',
    '    html-math-method:',
    '      method: katex',
    '      url: ../katex-assets/dist/',
    '',
  ].join('\n'))
  write(root, 'decks/talk-slides.qmd', [
    '---',
    'title: Talk',
    'format: acme/live-revealjs',
    '---',
    '',
    '{{< include ../shared/setup.qmd >}}',
    '',
    '![plot](fig-plot.png)',
    '',
    '```{r}',
    '#| label: load',
    'source("../shared/load.R")',
    '```',
    '',
  ].join('\n'))
  write(root, 'shared/setup.qmd', 'setup include\n')
  write(root, 'shared/load.R', 'x <- 1\n')
  write(root, 'decks/fig-plot.png', 'fake-png-bytes')
  write(root, 'class.scss', '@use "tokens";\nbody { color: red; }\n')
  write(root, '_tokens.scss', '$ink: black;\n')
  write(root, 'homework/solution-callout.lua', '-- filter bytes\n')
  symlinkSync('solution-callout.lua', join(root, 'homework', 'custom-callout.lua'))
  write(root, 'katex-assets/dist/katex.min.css', '/* css */\n')
  mkdirSync(join(root, '_extensions', 'acme', 'live'), { recursive: true })
  write(root, '_extensions/acme/live/_extension.yml', 'title: live\n')
  mkdirSync(join(root, 'decks', '_extensions', 'acme', 'svgzoom'), { recursive: true })
  write(root, 'decks/_extensions/acme/svgzoom/_extension.yml', 'title: svgzoom\n')
  write(root, 'decks/_extensions/acme/svgzoom/svg-zoom.js', '// zoom\n')
  write(root, 'decks/talk-slides.html', '<!-- stale render -->\n')
  return root
}

test('deck closure keeps working: profile verbatim, metadata, extensions', async () => {
  const root = fixtureDeckCourse()
  try {
    const closure = await computeDocClosure(root, 'decks/talk-slides.qmd')
    assert.equal(closure.kind, 'deck')
    assert.equal(closure.quartoYml.mode, 'verbatim')
    assert.ok(closure.quartoYml.rel.endsWith('_quarto-slides.yml'))
    assert.deepEqual(closure.files, [
      '_extensions/acme/live/_extension.yml',
      '_tokens.scss',
      'class.scss',
      'decks/_extensions/acme/svgzoom/_extension.yml',
      'decks/_extensions/acme/svgzoom/svg-zoom.js',
      'decks/_metadata.yml',
      'decks/fig-plot.png',
      'decks/talk-slides.qmd',
      'homework/custom-callout.lua',
      'katex-assets/dist/katex.min.css',
      'shared/load.R',
      'shared/setup.qmd',
    ])
    // The linked filter resolves to the target's bytes at the written path.
    assert.equal(
      readFileSync(closure.sources['homework/custom-callout.lua'], 'utf8'),
      '-- filter bytes\n',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing markdown reference fails naming the referrer', async () => {
  const root = fixtureChapterCourse()
  try {
    write(root, 'chapters/talk.qmd',
      `${readFileSync(join(root, 'chapters', 'talk.qmd'), 'utf8')}\n![gone](no-such.png)\n`)
    await assert.rejects(
      () => computeDocClosure(root, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError
        && /incomplete closure/.test(error.message)
        && /chapters\/talk\.qmd → no-such\.png/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every recognised chunk read follows the chunk-data rule; a missing sourced script still refuses', async () => {
  const root = fixtureChapterCourse()
  const talk = readFileSync(join(root, 'chapters', 'talk.qmd'), 'utf8')
  try {
    // readLines and read.delim are on the one maintained list
    // (RECOGNISED_READ_FUNCTIONS) and were not on the closure's former copy.
    write(root, 'data/notes.txt', 'note\n')
    write(root, 'chapters/talk.qmd', `${talk}\n\`\`\`{r}\nnotes = readLines("data/notes.txt")\nlater = read.delim("data/not-yet.tsv")\n\`\`\`\n`)
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.ok(closure.files.includes('chapters/data/notes.txt'), closure.files.join(', '))
    assert.deepEqual(closure.warnings.map(warning => warning.match(/: ([^:]+)$/)?.[1]), ['data/guarded.csv', 'data/not-yet.tsv'])

    write(root, 'chapters/talk.qmd', `${talk}\n\`\`\`{r}\nsource("helpers/missing.R")\n\`\`\`\n`)
    await assert.rejects(
      () => computeDocClosure(root, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError && /chapters\/talk\.qmd → .*helpers\/missing\.R/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a reference escaping the course root fails rather than pulling a foreign file', async () => {
  const root = fixtureDeckCourse()
  try {
    write(root, 'decks/talk-slides.qmd',
      `${readFileSync(join(root, 'decks', 'talk-slides.qmd'), 'utf8')}\n![evil](../../../../etc/hostname)\n`)
    await assert.rejects(
      () => computeDocClosure(root, 'decks/talk-slides.qmd'),
      error => error instanceof DocClosureError && /escapes the course root/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a file that is neither chapter nor deck is refused', async () => {
  const root = fixtureChapterCourse()
  try {
    await assert.rejects(
      () => computeDocClosure(root, 'shared/shared-code.qmd'),
      error => error instanceof DocClosureError && /neither a declared book chapter nor a declared deck/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('materialize writes the tree plus standalone config with no symlinks', async () => {
  const root = fixtureChapterCourse()
  const out = mkdtempSync(join(tmpdir(), 'tlda-doc-materialize-'))
  try {
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    const result = materializeDocClosure(closure, out)
    assert.equal(result.files, closure.files.length + 1)
    assert.ok(existsSync(join(out, 'chapters', 'talk.qmd')))
    assert.ok(existsSync(join(out, '_quarto.yml')))
    assert.match(readFileSync(join(out, '_quarto.yml'), 'utf8'), /type: default/)
    // The linked include arrives as a real file with the target's bytes.
    const linked = join(out, 'chapters', 'shared-code.qmd')
    assert.equal(lstatSync(linked).isSymbolicLink(), false)
    assert.equal(readFileSync(linked, 'utf8'), 'setup include\n')
    assert.ok(!existsSync(join(out, 'chapters', 'talk.html')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})

test('materialize refresh keeps .git and clears everything else', async () => {
  const root = fixtureChapterCourse()
  const out = mkdtempSync(join(tmpdir(), 'tlda-doc-materialize-'))
  try {
    mkdirSync(join(out, '.git'), { recursive: true })
    writeFileSync(join(out, '.git', 'marker'), 'keep\n')
    writeFileSync(join(out, 'stale.txt'), 'drop\n')
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    materializeDocClosure(closure, out)
    assert.equal(readFileSync(join(out, '.git', 'marker'), 'utf8'), 'keep\n')
    assert.ok(!existsSync(join(out, 'stale.txt')))
    assert.ok(existsSync(join(out, 'chapters', 'talk.qmd')))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(out, { recursive: true, force: true })
  }
})

// Quarto reads an include beginning with `/` against the project root. The
// course relies on it: `shared/shared-code.qmd` carries
// `{{< include /shared/shared-style.qmd >}}` and is reached through the
// `chapters/shared` and `decks/shared` symlinks, so resolving the include
// against the including file's directory looked for
// `chapters/shared/shared/shared-style.qmd` and failed every closure in the
// course. Reached through a symlinked directory here for the same reason.
test('an include beginning with / resolves against the project root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-rootrel-'))
  try {
    write(root, '_quarto.yml', [
      'project:',
      '  type: tlda',
      'book:',
      '  chapters:',
      '    - chapters/talk.qmd',
      '',
    ].join('\n'))
    write(root, 'shared/style.qmd', 'styled\n')
    write(root, 'shared/code.qmd', '{{< include /shared/style.qmd >}}\n')
    write(root, 'chapters/talk.qmd', '{{< include shared/code.qmd >}}\n')
    symlinkSync('../shared', join(root, 'chapters', 'shared'))

    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    const files = closure.files.map((entry) => (typeof entry === 'string' ? entry : entry.rel ?? entry.path))
    // The project-root path, not a path under the including file's directory.
    assert.ok(files.includes('shared/style.qmd'), `expected shared/style.qmd in ${JSON.stringify(files)}`)
    assert.ok(!files.some((rel) => rel.endsWith('shared/shared/style.qmd')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refs inside an include at another depth resolve from the including document, as sync and Quarto read them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-include-base-'))
  try {
    write(root, '_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
    write(root, 'chapters/talk.qmd', '# Talk\n\n{{< include ../shared/parts/lib.qmd >}}\n')
    // Pasted into chapters/talk.qmd, so every relative ref below is read from chapters/.
    write(root, 'shared/parts/lib.qmd', [
      '![plot](figs/plot.png)',
      '',
      '```{r}',
      'x = read.csv("data/x.csv")',
      'source("../R/helpers.R")',
      '```',
      '',
    ].join('\n'))
    // Both candidates exist, so only the base decides which one is carried.
    for (const dir of ['chapters', 'shared/parts']) {
      write(root, `${dir}/figs/plot.png`, 'png')
      write(root, `${dir}/data/x.csv`, 'v\n1\n')
    }
    write(root, 'R/helpers.R', '# helpers\n')
    write(root, 'shared/R/helpers.R', '# wrong helpers\n')

    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    const sync = scanMarkdownDependencyClosure('chapters/talk.qmd', root, { includeNavigationLinks: false })
    const expected = ['R/helpers.R', 'chapters/data/x.csv', 'chapters/figs/plot.png']
    const candidates = files => files.filter(file => /(?:figs\/plot\.png|data\/x\.csv|helpers\.R)$/.test(file)).sort()
    assert.deepEqual(candidates(closure.files), expected)
    assert.deepEqual(candidates(sync.files), expected)
    assert.deepEqual(closure.warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function runDirCourse(root, { config = '', profiles = {} } = {}) {
  write(root, '_quarto.yml', ['project:', '  type: tlda', ...config.split('\n').filter(Boolean), 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
  for (const [name, body] of Object.entries(profiles)) write(root, `_quarto-${name}.yml`, body)
  write(root, 'chapters/talk.qmd', '# Talk\n\n```{r}\nx = read.csv("data/x.csv")\n```\n')
  write(root, 'data/x.csv', 'root\n')
  write(root, 'chapters/data/x.csv', 'beside\n')
}

for (const [label, options] of [
  ['the project config', { config: '  execute-dir: project' }],
  ['an active profile', { config: 'profile:\n  default: course', profiles: { course: 'project:\n  execute-dir: project\n' } }],
]) {
  test(`under execute-dir: project set in ${label}, a chunk read resolves from the project root, as in sync`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-doc-execute-dir-'))
    try {
      runDirCourse(root, options)
      const closure = await computeDocClosure(root, 'chapters/talk.qmd')
      const sync = scanMarkdownDependencyClosure('chapters/talk.qmd', root, { includeNavigationLinks: false })
      const data = files => files.filter(file => file.endsWith('x.csv')).sort()
      assert.deepEqual(data(closure.files), ['data/x.csv'])
      assert.deepEqual(data(sync.files), ['data/x.csv'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('an inline r source() inside an include at another depth resolves from the including document', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-inline-source-'))
  try {
    write(root, '_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
    write(root, 'chapters/talk.qmd', '# Talk\n\n{{< include ../shared/parts/lib.qmd >}}\n')
    write(root, 'shared/parts/lib.qmd', 'Loaded: `r source("../R/h.R")`\n')
    write(root, 'R/h.R', '# helpers\n')
    write(root, 'shared/R/h.R', '# beside the include, not where R runs\n')
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.ok(closure.files.includes('R/h.R'), closure.files.join(', '))
    assert.ok(!closure.files.includes('shared/R/h.R'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inside an include, a resource present only beside the include is carried with a warning; a nested include there refuses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-include-beside-'))
  try {
    write(root, '_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
    write(root, 'chapters/talk.qmd', '# Talk\n\n{{< include ../shared/parts/lib.qmd >}}\n')
    write(root, 'shared/parts/lib.qmd', '![plot](figs/plot.png)\n')
    write(root, 'shared/parts/figs/plot.png', 'png')
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.ok(closure.files.includes('shared/parts/figs/plot.png'), closure.files.join(', '))
    assert.equal(closure.warnings.length, 1)
    assert.match(closure.warnings[0], /figs\/plot\.png is not where Quarto reads it \(chapters\/figs\/plot\.png\)/)

    write(root, 'shared/parts/lib.qmd', '{{< include nested.qmd >}}\n')
    write(root, 'shared/parts/nested.qmd', 'nested\n')
    await assert.rejects(
      () => computeDocClosure(root, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError && /shared\/parts\/lib\.qmd → nested\.qmd/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a deck root\'s execute-dir comes from the slides profile the build renders it with', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-deck-execute-dir-'))
  try {
    // The course config says file; the slides profile the build passes for
    // this deck says project.
    write(root, '_quarto.yml', 'project:\n  type: default\n  execute-dir: file\n')
    write(root, '_quarto-slides.yml', 'project:\n  type: default\n  execute-dir: project\n  render:\n    - decks/talk-slides.qmd\nformat: revealjs\n')
    write(root, 'decks/talk-slides.qmd', '# Talk\n\n```{r}\nx = read.csv("data/deck.csv")\n```\n')
    write(root, 'data/deck.csv', 'root\n')
    write(root, 'decks/data/deck.csv', 'beside\n')
    const closure = await computeDocClosure(root, 'decks/talk-slides.qmd')
    assert.equal(closure.kind, 'deck')
    assert.deepEqual(closure.files.filter(file => file.endsWith('deck.csv')), ['data/deck.csv'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a link to a rendered page or an absent generated handout archive is render output: warned, not carried, not refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-render-output-'))
  try {
    write(root, '_quarto.yml', ['project:', '  type: tlda', 'filters:', '  - homework/handout-download.lua', 'book:', '  chapters:', '    - chapters/talk.qmd', '    - homework/hw.solutions.qmd', ''].join('\n'))
    write(root, 'chapters/talk.qmd', '# Talk\n\nSee [the homework](../homework/hw.html).\n')
    write(root, 'homework/hw.qmd', '# HW\n')
    write(root, 'homework/hw.solutions.qmd', '# HW solutions\n\nCompare [the handout page](hw.html).\n')
    write(root, 'homework/handout-download.lua', '-- handout download\n')

    const chapter = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.ok(!chapter.files.some(file => file.endsWith('.html')), chapter.files.join(', '))
    assert.deepEqual(chapter.warnings, ['chapters/talk.qmd: ../homework/hw.html is the rendered page of homework/hw.qmd, render output not present; not carried'])

    const solutions = await computeDocClosure(root, 'homework/hw.solutions.qmd')
    assert.ok(!solutions.files.some(file => file.endsWith('.zip') || file.endsWith('.html')), solutions.files.join(', '))
    assert.deepEqual(solutions.warnings.sort(), [
      'homework/hw.solutions.qmd: handout archive homework/handouts/hw.solutions-handout.zip is generated by the handout build and absent; not carried',
      'homework/hw.solutions.qmd: hw.html is the rendered page of homework/hw.qmd, render output not present; not carried',
    ])

    // Control: an .html with no .qmd behind it is a missing file, as before.
    write(root, 'chapters/talk.qmd', '# Talk\n\nSee [gone](../homework/gone.html).\n')
    await assert.rejects(
      () => computeDocClosure(root, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError && /chapters\/talk\.qmd → \.\.\/homework\/gone\.html/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A course that generates an include in pre-render: shared/code.qmd is a
// committed link into a folder the course's git ignores, empty until the
// pre-render writes it. chapters/shared links to ../shared, as in the course.
function generatedIncludeCourse(root, { git = true, ignore = 'shared/generated/\n' } = {}) {
  write(root, '_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
  write(root, 'chapters/talk.qmd', '# Talk\n\n{{< include shared/code.qmd >}}\n')
  mkdirSync(join(root, 'shared'), { recursive: true })
  symlinkSync('generated/code.qmd', join(root, 'shared', 'code.qmd'))
  symlinkSync('../shared', join(root, 'chapters', 'shared'))
  if (git) {
    execFileSync('git', ['init', '-q', root])
    write(root, '.gitignore', ignore)
    execFileSync('git', ['-C', root, 'add', '-A'])
  }
}

for (const [label, options, extracts] of [
  ['a git checkout that ignores the generated folder', {}, true],
  ['a git checkout that does not ignore it', { ignore: 'other/\n' }, false],
  ['a course that is not a git checkout', { git: false }, false],
]) {
  test(`an include linked into generated output, in ${label}, ${extracts ? 'warns and extracts' : 'still refuses'}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-doc-generated-include-'))
    try {
      generatedIncludeCourse(root, options)
      if (extracts) {
        const closure = await computeDocClosure(root, 'chapters/talk.qmd')
        assert.ok(!closure.files.some(file => file.includes('code.qmd')), closure.files.join(', '))
        assert.deepEqual(closure.warnings, ["chapters/talk.qmd: shared/code.qmd names shared/generated/code.qmd, which the course's git ignores (generated output, absent in this checkout); not carried, and the extracted project will not regenerate it"])
      } else {
        await assert.rejects(
          () => computeDocClosure(root, 'chapters/talk.qmd'),
          error => error instanceof DocClosureError && /incomplete closure/.test(error.message) && /chapters\/talk\.qmd → shared\/code\.qmd/.test(error.message),
        )
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

function htmlRuleCourse(root, talk) {
  write(root, 'course/_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
  write(root, 'course/chapters/talk.qmd', talk)
  return join(root, 'course')
}

test('a committed .html beside its .qmd is carried as a file, not dropped as render output', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-html-committed-'))
  try {
    const course = htmlRuleCourse(root, '# Talk\n\nSee [the notes](notes.html).\n')
    write(root, 'course/chapters/notes.qmd', '# Notes\n')
    write(root, 'course/chapters/notes.html', '<p>hand-written</p>\n')
    const closure = await computeDocClosure(course, 'chapters/talk.qmd')
    assert.ok(closure.files.includes('chapters/notes.html'), closure.files.join(', '))
    assert.deepEqual(closure.warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a rendered-page link leaving the course is refused as an escape, not warned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-html-escape-'))
  try {
    const course = htmlRuleCourse(root, '# Talk\n\nSee [outside](../../outside.html).\n')
    write(root, 'outside.qmd', '# Outside, beside the course\n')
    await assert.rejects(
      () => computeDocClosure(course, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError && /escapes the course root/.test(error.message) && /\.\.\/\.\.\/outside\.html/.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a generated include that exists in the checkout is carried as an ordinary file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-doc-generated-present-'))
  try {
    generatedIncludeCourse(root)
    // The pre-render has run, as in the live course.
    write(root, 'shared/generated/code.qmd', 'generated\n')
    const closure = await computeDocClosure(root, 'chapters/talk.qmd')
    assert.ok(closure.files.includes('chapters/shared/code.qmd'), closure.files.join(', '))
    assert.deepEqual(closure.warnings, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a parent repository that tracks nothing in the course is not the course\'s git: a missing image still refuses', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tlda-doc-dotfiles-parent-'))
  try {
    // A dotfiles repository at home ignores everything; the course is not its own repository.
    execFileSync('git', ['init', '-q', home])
    write(home, '.gitignore', '*\n')
    const course = join(home, 'course')
    write(course, '_quarto.yml', ['project:', '  type: tlda', 'book:', '  chapters:', '    - chapters/talk.qmd', ''].join('\n'))
    write(course, 'chapters/talk.qmd', '# Talk\n\n![gone](figs/gone.png)\n')
    await assert.rejects(
      () => computeDocClosure(course, 'chapters/talk.qmd'),
      error => error instanceof DocClosureError && /incomplete closure/.test(error.message) && /chapters\/talk\.qmd → figs\/gone\.png/.test(error.message),
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a monorepo that tracks the course is the course\'s git: an include linked into its ignored generated folder warns', async () => {
  const mono = mkdtempSync(join(tmpdir(), 'tlda-doc-monorepo-'))
  try {
    const course = join(mono, 'courses', 'stats')
    generatedIncludeCourse(course, { git: false })
    execFileSync('git', ['init', '-q', mono])
    write(mono, '.gitignore', 'courses/stats/shared/generated/\n')
    execFileSync('git', ['-C', mono, 'add', '-A'])
    const closure = await computeDocClosure(course, 'chapters/talk.qmd')
    assert.equal(closure.warnings.length, 1)
    assert.match(closure.warnings[0], /names shared\/generated\/code\.qmd, which the course's git ignores/)
  } finally {
    rmSync(mono, { recursive: true, force: true })
  }
})

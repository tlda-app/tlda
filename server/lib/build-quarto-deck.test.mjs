import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildQuartoProject,
  filterAuthoringPreRenderEntries,
  linkedDeck,
  projectPreRenderGeneratesSharedCode,
  withFilteredProjectPreRender,
  withProjectPreRenderDisabled,
} from './build-quarto-project.mjs'
import { copyReaderInputs } from './reader-inputs.mjs'
import { parse as parseYaml } from 'yaml'
import { bookRootsFrom } from '../../shared/quarto-project-config.mjs'
import { retainArtifact } from './build-artifacts.mjs'
import { createDocumentManifest } from './document-manifest.mjs'
import { finalizeDocumentBuild } from './document-build-finalizer.mjs'
import { closeProjectStore, createProject, initProjectStore } from './project-store.mjs'

// A reveal deck as quarto renders one: the slides container, three slides, and
// the initialize call the parser reads dimensions from. Small on purpose --
// the slide ADDRESS SPACE is what the adapter must carry, not the content.
const DECK_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Deck</title></head><body>
<div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block"><h1>Deck Title</h1></section>
<section class="slide level2"><h2>One</h2><p>first</p></section>
<section class="slide level2"><h2>Two</h2><p>second</p></section>
</div></div>
<script>Reveal.initialize({ width: 1290, height: 1000 })</script>
</body></html>
`

const CHAPTER_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Chapter</title></head><body>
<main><h1>Chapter Title</h1><p>prose without a single slide container</p></main>
</body></html>
`

test('a derived render retains project settings and restores the authored config on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-derived-context-'))
  const configPath = join(dir, '_quarto.yml')
  const original = '# authored config\nproject:\n  type: default\n  render: [homework/master.qmd]\n  pre-render: [python3 bin/generate.py]\nformat: live-html\nfilters: [project-filter.lua]\n'
  writeFileSync(configPath, original)
  try {
    const failure = new Error('render failed')
    await assert.rejects(withProjectPreRenderDisabled(dir, async () => {
      const config = parseYaml(readFileSync(configPath, 'utf8'))
      assert.ok(config.project.render.includes('homework/master.handout.qmd'))
      assert.equal(config.format, 'live-html')
      assert.deepEqual(config.filters, ['project-filter.lua'])
      assert.deepEqual(config.project['pre-render'], [])
      throw failure
    }, 'homework/master.handout.qmd'), error => error === failure)
    assert.equal(readFileSync(configPath, 'utf8'), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A book resolves its format's extensions only for files in its chapter list,
// so a generated handout outside it failed with "Unable to read the extension
// 'live'" (homework-07 on testing, 2026-11-14).
test('a derived render takes its master\'s place in a book\'s chapter list, and the config is restored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-derived-book-'))
  const configPath = join(dir, '_quarto.yml')
  const original = [
    '# authored config', 'project:', '  type: tlda', '  pre-render:', '    - bin/build-handouts.py',
    'book:', '  title: Course', '  chapters:',
    '    - part: index.qmd', '      chapters:', '        - chapters/intro.qmd', '        - homework/homework-07.qmd # the master',
    '    - part: part1.qmd', '      chapters:', '        - chapters/later.qmd',
    '    - references.qmd', 'format: live-html', '',
  ].join('\n')
  writeFileSync(configPath, original)
  try {
    const failure = new Error('render failed')
    await assert.rejects(withProjectPreRenderDisabled(dir, async () => {
      const config = parseYaml(readFileSync(configPath, 'utf8'))
      assert.deepEqual(bookRootsFrom(config), [
        'index.qmd', 'chapters/intro.qmd', 'homework/homework-07.handout.qmd', 'part1.qmd', 'chapters/later.qmd', 'references.qmd',
      ])
      assert.deepEqual(config.project.render, ['homework/homework-07.handout.qmd'])
      assert.deepEqual(config.project['pre-render'], [])
      assert.equal(config.format, 'live-html')
      throw failure
    }, 'homework/homework-07.handout.qmd', 'homework/homework-07.qmd'), error => error === failure)
    assert.equal(readFileSync(configPath, 'utf8'), original)

    // A master the book does not list: the handout joins the end of the list.
    const unlisted = original.replace('        - homework/homework-07.qmd # the master\n', '')
    writeFileSync(configPath, unlisted)
    await withProjectPreRenderDisabled(dir, async () => {
      assert.deepEqual(bookRootsFrom(parseYaml(readFileSync(configPath, 'utf8'))).at(-1), 'homework/homework-07.handout.qmd')
    }, 'homework/homework-07.handout.qmd', 'homework/homework-07.qmd')
    assert.equal(readFileSync(configPath, 'utf8'), unlisted)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeLinkedPage(into, file, html) {
  const abs = join(into, file)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, html)
  return abs
}

const linkerPage = (file, root) => ({
  file, title: '', width: 1041, height: 1000,
  source: { file: root },
  build: { buildId: 'build-1', sourceRevision: 'rev-1', retainedAt: '2026-10-06T00:00:00.000Z' },
})

test('linkedDeck recognizes a single reveal page as a deck', () => {
  const into = mkdtempSync(join(tmpdir(), 'tlda-quarto-deck-'))
  try {
    writeLinkedPage(into, 'decks/deck.html', DECK_HTML)
    const deck = linkedDeck({
      outputDir: into,
      pages: [linkerPage('decks/deck.html', 'decks/deck.qmd')],
      declaredRoots: ['decks/deck.qmd'],
    })
    assert.ok(deck, 'a single reveal page is a deck')
    assert.equal(deck.view.kind, 'slides')
    assert.equal(deck.view.capabilities.presentation, true)
    assert.equal(deck.pages.length, 1)
    assert.equal(deck.pages[0].slides.length, 3)
    assert.equal(deck.pages[0].slides[0].sourceKind, 'title-metadata')
    assert.ok(deck.pages[0].slides.slice(1).every(slide => slide.sourceKind === undefined))
    assert.deepEqual(
      deck.pages[0].slides.map(slide => slide.title),
      ['Deck Title', 'One', 'Two'],
    )
    assert.equal(deck.pages[0].width, 1290)
    assert.equal(deck.pages[0].height, 1000)
    // The linker's provenance travels with the deck entry: the version stamp
    // reads the build from the page list.
    assert.deepEqual(deck.pages[0].source, { file: 'decks/deck.qmd' })
    assert.equal(deck.pages[0].build.buildId, 'build-1')
    assert.equal(deck.pages[0].tocLevel, undefined)
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
})

test('linkedDeck rejects every non-deck shape', () => {
  const into = mkdtempSync(join(tmpdir(), 'tlda-quarto-deck-'))
  try {
    writeLinkedPage(into, 'chapters/chapter.html', CHAPTER_HTML)
    writeLinkedPage(into, 'decks/deck.html', DECK_HTML)
    const chapter = linkerPage('chapters/chapter.html', 'chapters/chapter.qmd')
    const deck = linkerPage('decks/deck.html', 'decks/deck.qmd')

    assert.equal(
      linkedDeck({ outputDir: into, pages: [chapter], declaredRoots: ['chapters/chapter.qmd'] }),
      null, 'a chapter page is not a deck',
    )
    assert.equal(
      linkedDeck({ outputDir: into, pages: [chapter, deck], declaredRoots: ['chapters/chapter.qmd', 'decks/deck.qmd'] }),
      null, 'a multi-page output keeps the html view even when one page parses',
    )
    assert.equal(
      linkedDeck({ outputDir: into, pages: [deck], declaredRoots: ['decks/deck.qmd', 'decks/other.qmd'] }),
      null, 'a book with one page linked is not a deck',
    )
    const deckWithCompanion = linkedDeck({
      outputDir: into,
      pages: [deck, chapter],
      declaredRoots: ['decks/deck.qmd', 'chapters/chapter.qmd'],
    })
    assert.ok(deckWithCompanion, 'a deck followed by declared companion source pages stays a deck with companion pages')
    assert.equal(deckWithCompanion.pages.length, 2)
    assert.equal(deckWithCompanion.pages[0].variant, 'slides')
    assert.equal(deckWithCompanion.pages[0].slides.length, 3)
    assert.equal(deckWithCompanion.pages[1].file, 'chapters/chapter.html')
    // Sections without slide classes are wrappers, not slides: a page the
    // parser cannot read stays html, the safe fallback.
    writeLinkedPage(into, 'decks/wrappers.html', DECK_HTML
      .replaceAll('class="slide level2"', '')
      .replaceAll('class="quarto-title-block"', ''))
    assert.equal(
      linkedDeck({
        outputDir: into,
        pages: [linkerPage('decks/wrappers.html', 'decks/wrappers.qmd')],
        declaredRoots: ['decks/wrappers.qmd'],
      }),
      null, 'zero parsed slides is not a deck',
    )
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
})

// A retained artifact seeded directly: the adapter relinks from it with
// liveRootsToCompile [] so no quarto binary runs. What this crosses is the
// production path from the linker's page list through detection to the
// manifest -- the exact stretch that stamped every deck html-pages.
async function buildFromRetained({ name, root, html, project, note = false, reader = false }) {
  const base = mkdtempSync(join(tmpdir(), 'tlda-quarto-deck-build-'))
  const projectDir = join(base, 'tree')
  const outputDir = join(base, 'out')
  const storeRoot = join(base, 'store')
  const seed = join(base, 'seed')
  mkdirSync(projectDir, { recursive: true })
  writeLinkedPage(seed, root.replace(/\.qmd$/i, '.html'), html)
  const buildId = reader ? 'retained-reader-build' : null
  if (note) {
    writeLinkedPage(projectDir, 'notes.md', '# An independent note\n')
    writeLinkedPage(projectDir, root, `${reader ? '---\ntlda:\n  reader: true\n---\n' : ''}# Deck\n`)
  }
  if (reader) {
    const file = `_assets/${buildId}/reader/deck.html`
    writeLinkedPage(seed, file, CHAPTER_HTML)
    writeFileSync(join(seed, 'reader-companion.json'), JSON.stringify({
      kind: 'reader', root, sourceRevision: 'rev-1', buildId, file, href: `/docs/${name}/${file}`,
    }))
  }
  await retainArtifact({
    project: name, root, branch: 'main', fromDir: seed,
    sourceRevision: 'rev-1', storeRoot, buildId,
  })
  const result = await buildQuartoProject(name, () => {}, {
    projectDir, outputDir,
    liveRootsToCompile: note ? null : [],
    ordinaryRoots: note ? [root, 'notes.md'] : [root],
    changedFiles: note ? ['notes.md'] : null,
    branch: 'main',
    sourceRevision: 'rev-1',
    storeRoot,
    project,
  })
  return { result, outputDir, base }
}

for (const reader of [false, true]) {
  test(`an independent Markdown root leaves the retained deck${reader ? ' and reader companion' : ''} unchanged`, async () => {
    const project = { name: 'mixed-deck', mainFile: 'deck.qmd', format: 'qmd', documentRoots: [
      { path: 'deck.qmd', format: 'qmd' }, { path: 'notes.md', format: 'markdown' },
    ] }
    const { result, outputDir, base } = await buildFromRetained({
      name: project.name, root: project.mainFile, html: DECK_HTML, project, note: true, reader,
    })
    try {
      assert.equal(result.ok, true)
      assert.deepEqual(result.compiled, [], 'a note-only edit invokes no Quarto compile')
      assert.equal(result.linked, 1, 'the note is not linked into the deck')
      assert.equal(result.manifest.pages.length, 1)
      assert.equal(result.manifest.pages[0].build.sourceRevision, 'rev-1')
      assert.equal(readFileSync(join(outputDir, 'deck.html'), 'utf8'), DECK_HTML)
      assert.equal(existsSync(join(outputDir, 'notes.html')), false)
      if (reader) {
        const companion = JSON.parse(readFileSync(join(outputDir, 'reader-companion.json'), 'utf8'))
        assert.equal(companion.buildId, result.manifest.pages[0].build.buildId)
        assert.equal(readFileSync(join(outputDir, companion.file), 'utf8'), CHAPTER_HTML)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
}

test('rejecting a chapter logs no parser warning', () => {
  const into = mkdtempSync(join(tmpdir(), 'tlda-quarto-deck-'))
  try {
    writeLinkedPage(into, 'chapters/chapter.html', CHAPTER_HTML)
    const warnings = []
    const warn = console.warn
    console.warn = (...args) => warnings.push(args)
    try {
      assert.equal(
        linkedDeck({
          outputDir: into,
          pages: [linkerPage('chapters/chapter.html', 'chapters/chapter.qmd')],
          declaredRoots: ['chapters/chapter.qmd'],
        }),
        null,
      )
    } finally {
      console.warn = warn
    }
    assert.deepEqual(warnings, [])
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
})

test('a quarto deck builds a slides manifest even when the record says html', async () => {
  // The misregistered shape production holds tonight: format qmd with a
  // stored html documentFormat. The linked bytes overrule it.
  const project = {
    name: 'deck', mainFile: 'decks/deck.qmd', format: 'qmd',
    sourceFormat: 'qmd', renderer: 'quarto', documentFormat: 'html',
  }
  const { result, outputDir, base } = await buildFromRetained({
    name: 'deck', root: 'decks/deck.qmd', html: DECK_HTML, project,
  })
  try {
    assert.equal(result.manifest.view.kind, 'slides')
    assert.equal(result.manifest.document.format, 'slides')
    assert.equal(result.manifest.pages.length, 1)
    assert.equal(result.manifest.pages[0].slides.length, 3)
    // What the pages are is the manifest's; the build hands the record no format.
    assert.equal(result.renderedFormat, undefined)
    // page-info.json is rewritten to the deck shape: the client reads it
    // directly, so the manifest alone would leave two descriptions of the
    // document. toc.json stays so the Outline panel lists section and slide headings.
    const pageInfo = JSON.parse(readFileSync(join(outputDir, 'page-info.json'), 'utf8'))
    assert.equal(pageInfo.length, 1)
    assert.equal(pageInfo[0].slides.length, 3)
    assert.equal(existsSync(join(outputDir, 'toc.json')), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('a quarto chapter still builds an html manifest', async () => {
  const project = { name: 'chapter', mainFile: 'chapters/chapter.qmd', format: 'qmd' }
  const { result, outputDir, base } = await buildFromRetained({
    name: 'chapter', root: 'chapters/chapter.qmd', html: CHAPTER_HTML, project,
  })
  try {
    assert.equal(result.manifest.view.kind, 'html-pages')
    assert.equal(result.manifest.document.format, 'html')
    assert.equal(result.manifest.pages[0].slides, undefined)
    assert.equal('renderedFormat' in result, false)
    assert.equal(existsSync(join(outputDir, 'toc.json')), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('failed roots still link a retained sibling deck and report each failure', async () => {
  const project = { name: 'partial-deck', mainFile: 'decks/deck.qmd', format: 'qmd' }
  const { base, outputDir } = await buildFromRetained({
    name: project.name, root: project.mainFile, html: DECK_HTML, project,
  })
  const failed = ['homework/missing.qmd', 'chapters/missing.qmd']
  try {
    const result = await buildQuartoProject(project.name, () => {}, {
      projectDir: join(base, 'tree'), outputDir, storeRoot: join(base, 'store'),
      sourceRevision: 'rev-2', project,
      ordinaryRoots: [project.mainFile, ...failed], liveRootsToCompile: failed,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(result.rootFailures.map(failure => failure.root), failed)
    assert.ok(result.rootFailures.every(failure => /not in the build tree/.test(failure.error)))
    assert.equal(result.manifest.view.kind, 'slides')
    assert.equal(result.manifest.pages[0].slides.length, 3)
    assert.equal(result.manifest.pages[0].build.sourceRevision, 'rev-1')
    assert.deepEqual(result.unbuilt, failed)
    assert.deepEqual(result.publishedRoots, [])
    assert.equal(readFileSync(join(outputDir, 'decks/deck.html'), 'utf8'), DECK_HTML)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('the finalizer writes no document format onto the record, deck or not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-quarto-deck-finalizer-'))
  try {
    await initProjectStore(root)
    createProject({ name: 'doc', documentRoots: ['decks/deck.qmd'] })
    const updates = []
    const reporter = {
      updateProject: async (name, update) => updates.push({ name, update }),
      broadcastSignal: () => {},
    }
    const manifest = createDocumentManifest(
      { sourceFormat: 'qmd', renderer: 'quarto', documentFormat: 'slides', mainFile: 'decks/deck.qmd' },
      [{ file: 'decks/deck.html', width: 1290, height: 1000, slides: [{ index: 0 }] }],
      { sourceMapping: 'none', view: {
        kind: 'slides', capabilities: { presentation: true, sourceMapping: false, searchableText: true },
      } },
    )
    // An older adapter's renderedFormat is not carried onto the record either.
    await finalizeDocumentBuild('doc', { manifest, renderedFormat: 'slides' }, reporter)
    await finalizeDocumentBuild('doc', { manifest }, reporter)
    for (const { update } of updates) {
      assert.equal('documentFormat' in update, false)
      assert.equal('renderedFormat' in update, false)
    }
    assert.equal(updates[0].update.pages, 1)
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

// The course's pre-render as it stands: the class library is generated by its
// own entry, which an item build needs, and the handout zips by another, which
// it does not.
test('filterAuthoringPreRenderEntries keeps the class-library entry and strips build-handouts', () => {
  const entries = [
    'python3 bin/generate-shared-code.py',
    'python3 bin/build-class-library.py',
    'bin/build-handouts.py',
  ]
  assert.deepEqual(filterAuthoringPreRenderEntries(entries, 'homework/homework-random-variables-and-moments.qmd'), ['python3 bin/build-class-library.py'])
})

test('withFilteredProjectPreRender strips only Classroom/course-wide/duplicate hooks and preserves user pre-render hooks', async () => {
  const entries = [
    'python3 bin/generate-index.py',
    'python3 bin/generate-shared-code.py',
    'bin/build-handouts.py',
    'python3 bin/make-handout.py homework/hw.qmd homework/hw.handout.qmd',
    'node bin/check-macros-defined.mjs --book',
    'node bin/check-macros-defined.mjs chapters/custom.qmd',
    'python3 scripts/user-hook.py --flag',
  ]
  assert.deepEqual(
    filterAuthoringPreRenderEntries(entries, 'decks/chapter-bootstrap-slides.qmd'),
    [
      'node bin/check-macros-defined.mjs chapters/custom.qmd',
      'python3 scripts/user-hook.py --flag',
    ],
  )
  assert.deepEqual(
    filterAuthoringPreRenderEntries(entries, './index.qmd'),
    [
      'python3 bin/generate-index.py',
      'node bin/check-macros-defined.mjs chapters/custom.qmd',
      'python3 scripts/user-hook.py --flag',
    ],
  )

  const dir = mkdtempSync(join(tmpdir(), 'quarto-filtered-prerender-'))
  const configPath = join(dir, '_quarto.yml')
  const original = [
    '# authored config',
    'project:',
    '  type: tlda',
    '  pre-render:',
    '    - python3 bin/generate-index.py',
    '    - python3 bin/generate-shared-code.py',
    '    - bin/build-handouts.py',
    '    - node bin/check-macros-defined.mjs --book',
    '    - python3 scripts/user-hook.py',
    'format: live-html',
    '',
  ].join('\n')
  writeFileSync(configPath, original)
  try {
    await withFilteredProjectPreRender(dir, 'decks/chapter-bootstrap-slides.qmd', async () => {
      const during = parseYaml(readFileSync(configPath, 'utf8'))
      assert.deepEqual(during.project['pre-render'], ['python3 scripts/user-hook.py'])
    })
    assert.equal(readFileSync(configPath, 'utf8'), original)

    const boom = new Error('render boom')
    await assert.rejects(
      withFilteredProjectPreRender(dir, 'index.qmd', async () => {
        const during = parseYaml(readFileSync(configPath, 'utf8'))
        assert.deepEqual(during.project['pre-render'], [
          'python3 bin/generate-index.py',
          'python3 scripts/user-hook.py',
        ])
        throw boom
      }),
      error => error === boom,
    )
    assert.equal(readFileSync(configPath, 'utf8'), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A book resolves its format's `live` extension only for files in its chapter
// list; course main comments homework-comparing-estimators out of it, and its
// master failed with "Unable to read the extension 'live'" (2026-11-15).
test('a homework master renders in its own place in a book\'s chapter list, with the filtered hooks, and the config is restored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-master-book-'))
  const configPath = join(dir, '_quarto.yml')
  const listed = [
    '# authored config', 'project:', '  type: tlda', '  pre-render:',
    '    - bin/build-handouts.py', '    - python3 scripts/user-hook.py',
    'book:', '  title: Course', '  chapters:',
    '    - part: index.qmd', '      chapters:', '        - chapters/intro.qmd', '        - homework/homework-07.qmd # the master',
    '    - references.qmd', 'format: live-html', '',
  ].join('\n')
  const unlisted = listed.replace('        - homework/homework-07.qmd # the master\n', '')
  const noHooks = unlisted.replace(/  pre-render:\n(?:    - .*\n)+/, '')
  try {
    for (const original of [listed, unlisted, noHooks]) {
      writeFileSync(configPath, original)
      await withFilteredProjectPreRender(dir, 'homework/homework-07.qmd', async () => {
        const config = parseYaml(readFileSync(configPath, 'utf8'))
        const roots = bookRootsFrom(config)
        assert.equal(roots.filter(root => root === 'homework/homework-07.qmd').length, 1)
        if (original === listed) assert.equal(roots[2], 'homework/homework-07.qmd')
        else assert.equal(roots.at(-1), 'homework/homework-07.qmd')
        if (original !== noHooks) assert.deepEqual(config.project['pre-render'], ['python3 scripts/user-hook.py'])
      }, { bookMember: true })
      assert.equal(readFileSync(configPath, 'utf8'), original)
    }
    // Without the option the authored list is what Quarto reads.
    writeFileSync(configPath, unlisted)
    await withFilteredProjectPreRender(dir, 'homework/homework-07.qmd', async () => {
      assert.equal(bookRootsFrom(parseYaml(readFileSync(configPath, 'utf8'))).includes('homework/homework-07.qmd'), false)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildQuartoProject runs generate-shared-code.py once upfront whenever compiling or staging a reader companion', async () => {
  assert.equal(projectPreRenderGeneratesSharedCode({ project: { 'pre-render': ['python3 bin/generate-shared-code.py'] } }), true)
  assert.equal(projectPreRenderGeneratesSharedCode({ project: { 'pre-render': ['bin/generate-index.py'] } }), false)
  assert.equal(projectPreRenderGeneratesSharedCode({}), false)

  const base = mkdtempSync(join(tmpdir(), 'tlda-quarto-shared-code-'))
  const tree = join(base, 'tree')
  const store = join(base, 'store')
  const outputDir = join(base, 'output')
  const countFile = join(tree, 'generated-count.txt')
  mkdirSync(join(tree, 'bin'), { recursive: true })
  mkdirSync(join(tree, 'shared'), { recursive: true })
  mkdirSync(join(tree, 'decks'), { recursive: true })
  mkdirSync(store, { recursive: true })
  mkdirSync(outputDir, { recursive: true })

  // Generator creates the symlinked target `copyReaderInputs` resolves and increments a run counter.
  const script = join(tree, 'bin', 'generate-shared-code.py')
  writeFileSync(
    script,
    [
      'from pathlib import Path',
      'p = Path("generated-count.txt")',
      'n = int(p.read_text()) if p.exists() else 0',
      'p.write_text(str(n + 1))',
      'out = Path("shared/shared-code_generated")',
      'out.mkdir(parents=True, exist_ok=True)',
      '(out / "shared-code-webr.qmd").write_text("```{webr}\\n1 + 1\\n```\\n")',
      '',
    ].join('\n'),
  )
  chmodSync(script, 0o755)
  symlinkSync('shared-code_generated/shared-code-webr.qmd', join(tree, 'shared', 'shared-code-webr.qmd'))

  const countRuns = () => (existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0)
  const project = { name: 'course', mainFile: 'chapters/missing.qmd', format: 'qmd' }

  try {
    // 1. Relink-only build (`liveRootsToCompile: []`, no reader companion) -> skips `generate-shared-code.py`.
    writeFileSync(
      join(tree, '_quarto.yml'),
      'project:\n  type: default\n  pre-render:\n    - python3 bin/generate-shared-code.py\n',
    )
    await buildQuartoProject('course', () => {}, {
      projectDir: tree, outputDir, storeRoot: store, sourceRevision: 'rev-0', project,
      ordinaryRoots: ['chapters/missing.qmd'], liveRootsToCompile: [],
    })
    assert.equal(countRuns(), 0, 'relink-only build does not spawn generate-shared-code.py')

    // 2. Ordinary root compile -> runs `generate-shared-code.py` once upfront (duplicate pre-render entry stripped during render).
    await buildQuartoProject('course', () => {}, {
      projectDir: tree, outputDir, storeRoot: store, sourceRevision: 'rev-1', project,
      ordinaryRoots: ['chapters/missing.qmd'], liveRootsToCompile: ['chapters/missing.qmd'],
    })
    assert.equal(countRuns(), 1, 'ordinary render runs generate-shared-code.py once upfront')

    // 3. Deck root compile -> also runs `generate-shared-code.py` upfront (decks support deckRSession / {webr}).
    writeFileSync(join(tree, '_quarto-slides.yml'), 'project:\n  type: default\n  render:\n    - decks/missing-slides.qmd\n')
    await buildQuartoProject('course', () => {}, {
      projectDir: tree, outputDir, storeRoot: store, sourceRevision: 'rev-2',
      project: { name: 'course', mainFile: 'decks/missing-slides.qmd', format: 'qmd' },
      ordinaryRoots: ['decks/missing-slides.qmd'], liveRootsToCompile: ['decks/missing-slides.qmd'],
    })
    assert.equal(countRuns(), 2, 'deck render preserves upfront generate-shared-code.py')
    rmSync(join(tree, 'shared', 'shared-code_generated'), { recursive: true, force: true })

    // 4. Supplemental root with pre-render disabled -> runs `generate-shared-code.py` upfront.
    mkdirSync(join(tree, 'supplemental'), { recursive: true })
    writeFileSync(join(tree, 'supplemental', 'topic.qmd'), '---\ntitle: Topic\n---\nBody.\n')
    writeFileSync(join(tree, 'supplemental', '_metadata.yml'), '[\n')
    writeFileSync(
      join(tree, '_quarto-supplemental.yml'),
      'project:\n  type: default\n  render:\n    - supplemental/topic.qmd\n',
    )
    await assert.rejects(
      buildQuartoProject('submission-course', () => {}, {
        projectDir: tree, outputDir, storeRoot: store, sourceRevision: 'rev-3',
        project: { name: 'submission-course', mainFile: 'supplemental/topic.qmd', format: 'qmd' },
        ordinaryRoots: ['supplemental/topic.qmd'], liveRootsToCompile: ['supplemental/topic.qmd'],
      }),
      /cannot be read as YAML/,
    )
    assert.equal(countRuns(), 3, 'supplemental render with pre-render disabled runs generate-shared-code.py upfront')
    rmSync(join(tree, 'shared', 'shared-code_generated'), { recursive: true, force: true })

    // 5. Reader-companion deck runs `generate-shared-code.py` before `copyReaderInputs` resolves symlink.
    writeFileSync(join(tree, 'decks', 'reader-deck.qmd'), '---\ntitle: Deck\ntlda:\n  reader: true\n---\n')
    await assert.rejects(
      buildQuartoProject('course', () => {}, {
        projectDir: tree, outputDir, storeRoot: store, sourceRevision: 'rev-4',
        project: { name: 'course', mainFile: 'decks/reader-deck.qmd', format: 'qmd' },
        ordinaryRoots: ['decks/reader-deck.qmd'], liveRootsToCompile: ['chapters/missing.qmd'],
      }),
      /reader companion does not match the retained primary deck/,
    )
    assert.equal(countRuns(), 4, 'reader-companion build runs generate-shared-code.py before copyReaderInputs')
    const readerCopy = join(base, 'reader-copy')
    copyReaderInputs(tree, readerCopy)
    assert.match(readFileSync(join(readerCopy, 'shared', 'shared-code-webr.qmd'), 'utf8'), /1 \+ 1/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

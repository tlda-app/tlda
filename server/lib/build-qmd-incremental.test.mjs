import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { changedFilesWithSeedFallback, clearQmdFreeze, publishIncrementalQmdOutput, qmdIncrementalRenderRoots } from './build-qmd.mjs'
import { isQuartoConfigFile, qmdDocumentsStaleByDependency, qmdFreshPageSources, qmdLinkCanonicalizer, qmdUnplacedChangedFiles } from './incremental-qmd-build.mjs'

test('a direct book-component edit selects only that component', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-incremental-test-'))
  try {
    mkdirSync(join(root, '_book'), { recursive: true })
    writeFileSync(join(root, '_book', 'tlda-manifest.json'), '{"version":1,"kind":"tlda","pages":[]}\n')
    writeFileSync(join(root, '_quarto.yml'), `book:\n  chapters:\n    - part: index.qmd\n      chapters:\n        - lectures/chapter-calibration-binary.qmd\n        - lectures/other.qmd\n`)
    writeFileSync(join(root, '_quarto-slides.yml'), `project:\n  render:\n    - lectures/chapter-calibration-binary-slides.qmd\n`)
    mkdirSync(join(root, 'lectures'), { recursive: true })
    writeFileSync(join(root, 'lectures', 'chapter-calibration-binary-slides.qmd'), '# deck\n')
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['lectures/chapter-calibration-binary.qmd']), ['lectures/chapter-calibration-binary.qmd'])
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['lectures/chapter-calibration-binary-slides.qmd']), ['lectures/chapter-calibration-binary-slides.qmd'])
    // Resolved-empty, not unknown: nothing reads it, so nothing renders and
    // the caller syncs it as an artifact instead of widening to the book.
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['shared-code.qmd']), [])
    assert.equal(qmdIncrementalRenderRoots(root, []), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a chapter-plus-config edit widens to the whole project', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-scope-config-'))
  try {
    writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/one.qmd\n`)
    // Config detection is name-based: the files need not exist.
    assert.equal(qmdIncrementalRenderRoots(root, ['chapters/one.qmd', '_quarto.yml']), null)
    assert.equal(qmdIncrementalRenderRoots(root, ['chapters/one.qmd', '_quarto-slides.yml']), null)
    assert.equal(qmdIncrementalRenderRoots(root, ['chapters/one.qmd', '_extensions/tlda/tlda-manifest.lua']), null)
    assert.equal(qmdIncrementalRenderRoots(root, ['_quarto.yml']), null)
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['chapters/one.qmd']), ['chapters/one.qmd'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a chapter-plus-orphan edit keeps the chapter', () => {
  // The dropped-edit regression: chapter + `_quarto.yml` once rendered only
  // index.qmd while the chapter edit sat missing from its page, build green.
  // A set that omits a changed root is never returned now.
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-scope-mixed-'))
  try {
    writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/one.qmd\n`)
    assert.deepEqual(
      qmdIncrementalRenderRoots(root, ['chapters/one.qmd', 'notes.txt']),
      ['chapters/one.qmd'],
    )
    assert.deepEqual(qmdUnplacedChangedFiles(root, ['chapters/one.qmd', 'notes.txt']), ['notes.txt'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('quarto configuration is the project file, its profiles and its extensions', () => {
  assert.equal(isQuartoConfigFile('_quarto.yml'), true)
  assert.equal(isQuartoConfigFile('_quarto.yaml'), true)
  assert.equal(isQuartoConfigFile('_quarto-slides.yml'), true)
  assert.equal(isQuartoConfigFile('_extensions/tlda/tlda-manifest.lua'), true)
  assert.equal(isQuartoConfigFile('chapters/one.qmd'), false)
  assert.equal(isQuartoConfigFile('homework/handouts/a-handout.zip'), false)
  assert.equal(isQuartoConfigFile('_quarto.yml.bak'), false)
  // Quarto merges a directory's `_metadata.yml` into every document beneath
  // it, so `decks/_metadata.yml` sets the format for every deck. Before this,
  // it matched nothing and the build refused the change instead of rendering
  // the documents it governs.
  assert.equal(isQuartoConfigFile('decks/_metadata.yml'), true)
  assert.equal(isQuartoConfigFile('_metadata.yaml'), true)
  assert.equal(isQuartoConfigFile('decks/_metadata.yml.bak'), false)
  assert.equal(isQuartoConfigFile('decks/metadata.yml'), false)
})

function writeLinkIncludeFixture(root) {
  mkdirSync(join(root, 'chapters'), { recursive: true })
  writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/one.qmd\n    - chapters/two.qmd\n`)
  // The link is load-bearing: index links the chapter the way the course
  // schedule page links every chapter. A link is navigation, not a build
  // dependency, so it must not mark index stale.
  writeFileSync(join(root, 'index.qmd'), '# Index\n\nRead [chapter one](chapters/one.qmd).\n')
  writeFileSync(join(root, 'chapters', 'one.qmd'), '# One\n\n{{< include ../shared.qmd >}}\n')
  writeFileSync(join(root, 'shared.qmd'), 'Shared prose.\n')
  // The symlinked include: `chapters/two.qmd` writes `{{< include
  // shared2.qmd >}}`, which resolves relative to the chapter — while the
  // change set names the real path, `shared2.qmd`. The two strings never
  // match, so without link resolution the edit maps to nothing. Modelled on
  // the course's `chapters/shared-code.qmd -> ../shared/shared-code.qmd`.
  writeFileSync(join(root, 'shared2.qmd'), 'More shared prose.\n')
  symlinkSync('../shared2.qmd', join(root, 'chapters', 'shared2.qmd'))
  writeFileSync(join(root, 'chapters', 'two.qmd'), '# Two\n\n{{< include shared2.qmd >}}\n')
}

// The executor's materialized tree: `materializeAcceptedRevision` follows
// mode-120000 entries and writes regular files, so by the time the build
// sees the tree the links are gone — `chapters/shared-code.qmd` is a
// regular file holding the target's bytes. The link map is the revision's
// git modes, threaded in as `sourceLinks`; the filesystem alone cannot
// answer "this path is a link" here.
function writeMaterializedLinkIncludeFixture(root) {
  mkdirSync(join(root, 'chapters'), { recursive: true })
  mkdirSync(join(root, 'shared'), { recursive: true })
  writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/one.qmd\n`)
  writeFileSync(join(root, 'index.qmd'), '# Index\n')
  writeFileSync(join(root, 'shared', 'shared-code.qmd'), 'Shared code.\n')
  writeFileSync(join(root, 'chapters', 'shared-code.qmd'), 'Shared code.\n')
  writeFileSync(join(root, 'chapters', 'one.qmd'), '# One\n\n{{< include shared-code.qmd >}}\n')
  return { 'chapters/shared-code.qmd': '../shared/shared-code.qmd' }
}

test('a chapter edit does not stale the page that links it', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-stale-link-'))
  try {
    writeLinkIncludeFixture(root)
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['chapters/one.qmd']), [])
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['chapters/one.qmd']), ['chapters/one.qmd'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shared-input edit renders the documents that include it', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-stale-include-'))
  try {
    writeLinkIncludeFixture(root)
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['shared.qmd']), ['chapters/one.qmd'])
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['shared.qmd']), ['chapters/one.qmd'])
    assert.deepEqual(qmdUnplacedChangedFiles(root, ['shared.qmd', 'notes.txt']), ['notes.txt'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shared-input edit behind a filesystem symlink renders the documents that include it', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-stale-symlink-'))
  try {
    writeLinkIncludeFixture(root)
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['shared2.qmd']), ['chapters/two.qmd'])
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['shared2.qmd']), ['chapters/two.qmd'])
    assert.deepEqual(qmdUnplacedChangedFiles(root, ['shared2.qmd', 'notes.txt']), ['notes.txt'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shared-input edit behind a materialized link resolves through the revision link map', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-stale-matlink-'))
  try {
    const sourceLinks = writeMaterializedLinkIncludeFixture(root)
    assert.deepEqual(
      qmdDocumentsStaleByDependency(root, ['shared/shared-code.qmd'], sourceLinks),
      ['chapters/one.qmd'],
    )
    assert.deepEqual(
      qmdIncrementalRenderRoots(root, ['shared/shared-code.qmd'], sourceLinks),
      ['chapters/one.qmd'],
    )
    assert.deepEqual(
      qmdUnplacedChangedFiles(root, ['shared/shared-code.qmd', 'notes.txt'], sourceLinks),
      ['notes.txt'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('without the link map a materialized link behaves as it does today', () => {
  // The control for the previous test: no map, no symlinks on disk, so
  // nothing resolves and the scope misses exactly as the executor did
  // before the fix. This pair is what proves the previous test measures
  // the map rather than the filesystem.
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-stale-matlink-ctrl-'))
  try {
    writeMaterializedLinkIncludeFixture(root)
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['shared/shared-code.qmd']), [])
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['shared/shared-code.qmd']), [])
    assert.deepEqual(
      qmdUnplacedChangedFiles(root, ['shared/shared-code.qmd', 'notes.txt']),
      ['shared/shared-code.qmd', 'notes.txt'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('link canonicalization follows chains, links to directories, and map-before-filesystem', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-link-canon-'))
  try {
    // A real link the map disagrees with: the explicit map wins, so a caller
    // that knows the revision's modes is never second-guessed by the disk.
    mkdirSync(join(root, 'chapters'), { recursive: true })
    writeFileSync(join(root, 'chapters', 'filesystem-target.qmd'), 'stale bytes\n')
    symlinkSync('filesystem-target.qmd', join(root, 'chapters', 'alias.qmd'))
    const canonical = qmdLinkCanonicalizer(root, {
      'chapters/alias.qmd': 'real.qmd',
      'chapters/chain.qmd': 'alias.qmd',
      assets: 'shared-assets',
    })
    assert.equal(canonical('chapters/alias.qmd'), 'chapters/real.qmd')
    assert.equal(canonical('chapters/chain.qmd'), 'chapters/real.qmd')
    assert.equal(canonical('assets/figure.svg'), 'shared-assets/figure.svg')
    assert.equal(canonical('chapters/plain.qmd'), 'chapters/plain.qmd')
    assert.equal(canonical('shared/shared-code.qmd'), 'shared/shared-code.qmd')
    // A Map works the same as a plain object.
    const viaMap = qmdLinkCanonicalizer(root, new Map([['chapters/alias.qmd', 'real.qmd']]))
    assert.equal(viaMap('chapters/alias.qmd'), 'chapters/real.qmd')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('link canonicalization stops at the project boundary instead of escaping it', () => {
  // A link pointing outside the project root must not pull an outside file
  // into the closure: resolution stops and the path compares as itself,
  // exactly as it does today. Decided, not merely handled.
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-link-escape-'))
  try {
    mkdirSync(join(root, 'chapters'), { recursive: true })
    writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/d.qmd\n`)
    writeFileSync(join(root, 'index.qmd'), '# Index\n')
    writeFileSync(join(root, 'chapters', 'd.qmd'), '# D\n\n{{< include evil.qmd >}}\n')
    const sourceLinks = {
      'chapters/evil.qmd': '../../outside.qmd',
      'chapters/abs.qmd': '/etc/hostname',
    }
    const canonical = qmdLinkCanonicalizer(root, sourceLinks)
    assert.equal(canonical('chapters/evil.qmd'), 'chapters/evil.qmd')
    assert.equal(canonical('chapters/abs.qmd'), 'chapters/abs.qmd')
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['outside.qmd'], sourceLinks), [])
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['chapters/evil.qmd'], sourceLinks), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a dangling link resolves lexically, matches nothing, and never throws', () => {
  // No existence check: the hop is followed lexically whether or not the
  // target exists, and the result matches no edge — the scanner records no
  // edge for an include it cannot read. Same scope as today, no throw.
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-link-dangle-'))
  try {
    mkdirSync(join(root, 'chapters'), { recursive: true })
    writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n    - chapters/d.qmd\n`)
    writeFileSync(join(root, 'index.qmd'), '# Index\n')
    writeFileSync(join(root, 'chapters', 'd.qmd'), '# D\n\n{{< include ghost.qmd >}}\n')
    symlinkSync('../missing.qmd', join(root, 'chapters', 'ghost.qmd'))
    const viaMap = qmdLinkCanonicalizer(root, { 'chapters/ghost.qmd': '../missing.qmd' })
    assert.equal(viaMap('chapters/ghost.qmd'), 'missing.qmd')
    // And via the filesystem fallback, with no map at all.
    const viaFilesystem = qmdLinkCanonicalizer(root, null)
    assert.equal(viaFilesystem('chapters/ghost.qmd'), 'missing.qmd')
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['missing.qmd']), [])
    assert.deepEqual(qmdDocumentsStaleByDependency(root, ['chapters/ghost.qmd']), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('link canonicalization refuses a cycle without hanging', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-link-cycle-'))
  try {
    const canonical = qmdLinkCanonicalizer(root, { a: 'b', b: 'a' })
    assert.equal(canonical('a'), 'a')
    assert.equal(canonical('b'), 'b')
    const self = qmdLinkCanonicalizer(root, { loop: 'loop' })
    assert.equal(self('loop'), 'loop')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('only pages this build rendered may be rewritten', () => {
  // The accretion guard at unit level: source-line marking is not idempotent
  // across passes (measured +184 bytes on an untouched chapter), so the
  // post-render loop must not touch seeded pages. The real-build version of
  // this lives in build-qmd-component-render.test.mjs.
  const page = (file) => ({ file: `${file}.html`, source: { file } })
  const rendered = [page('index.qmd'), page('chapters/one.qmd')]
  const seeded = new Set(['index.qmd', 'chapters/one.qmd'])
  assert.deepEqual(
    [...qmdFreshPageSources(rendered, [page('chapters/one.qmd')], seeded, ['chapters/one.qmd'])],
    ['chapters/one.qmd'],
  )
  assert.deepEqual(
    [...qmdFreshPageSources(rendered, [], seeded, [])].sort(),
    [],
  )
  assert.deepEqual(
    [...qmdFreshPageSources(rendered, [], seeded, null)].sort(),
    ['chapters/one.qmd', 'index.qmd'],
  )
  assert.deepEqual(
    [...qmdFreshPageSources([...rendered, page('chapters/two.qmd')], [], seeded, [])].sort(),
    ['chapters/two.qmd'],
  )
})

test('a component render invalidates only that component freeze', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-freeze-test-'))
  try {
    const changed = join(root, '_freeze', 'lectures', 'chapter-calibration-binary')
    const retained = join(root, '_freeze', 'lectures', 'other')
    mkdirSync(changed, { recursive: true })
    mkdirSync(retained, { recursive: true })
    writeFileSync(join(changed, 'execute-results.json'), 'stale')
    writeFileSync(join(retained, 'execute-results.json'), 'current')

    clearQmdFreeze(root, 'lectures/chapter-calibration-binary.qmd')

    assert.equal(existsSync(changed), false)
    assert.equal(existsSync(join(retained, 'execute-results.json')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a prose component written beside its source replaces the book page', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-publish-test-'))
  try {
    mkdirSync(join(root, 'lectures', 'chapter_files'), { recursive: true })
    mkdirSync(join(root, '_book', 'lectures', 'chapter_files'), { recursive: true })
    writeFileSync(join(root, '_book', 'tlda-manifest.json'), '{"version":1,"kind":"tlda","pages":[]}\n')
    writeFileSync(join(root, 'lectures', 'chapter.html'), '<html><body>new chapter</body></html>')
    writeFileSync(join(root, 'lectures', 'chapter_files', 'figure.svg'), 'new figure')
    writeFileSync(join(root, '_book', 'lectures', 'chapter.html'), 'old chapter')

    assert.equal(publishIncrementalQmdOutput(root, 'lectures/chapter.qmd'), true)
    assert.match(readFileSync(join(root, '_book', 'lectures', 'chapter.html'), 'utf8'), /new chapter/)
    assert.equal(readFileSync(join(root, '_book', 'lectures', 'chapter_files', 'figure.svg'), 'utf8'), 'new figure')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a reveal component cannot replace the last good book chapter', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-publish-deck-test-'))
  try {
    mkdirSync(join(root, 'lectures'), { recursive: true })
    mkdirSync(join(root, '_book', 'lectures'), { recursive: true })
    writeFileSync(join(root, '_book', 'tlda-manifest.json'), '{"version":1,"kind":"tlda","pages":[]}\n')
    writeFileSync(join(root, 'lectures', 'chapter.html'), '<div class="reveal"><div class="slides"></div></div>')
    writeFileSync(join(root, '_book', 'lectures', 'chapter.html'), 'last good chapter')

    assert.throws(
      () => publishIncrementalQmdOutput(root, 'lectures/chapter.qmd'),
      /produced a reveal deck instead of a book chapter/,
    )
    assert.equal(readFileSync(join(root, '_book', 'lectures', 'chapter.html'), 'utf8'), 'last good chapter')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an incremental scope without a seed renders everything', () => {
  assert.equal(changedFilesWithSeedFallback(['chapters/one.qmd'], false), null)
  assert.deepEqual(changedFilesWithSeedFallback(['chapters/one.qmd'], true), ['chapters/one.qmd'])
  assert.equal(changedFilesWithSeedFallback(null, false), null)
  assert.deepEqual(changedFilesWithSeedFallback([], false), [])
  assert.deepEqual(changedFilesWithSeedFallback(['chapters/one.qmd'], null), ['chapters/one.qmd'])
})

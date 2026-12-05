// A deck that sets `tlda.reader: true` is also rendered with the reader profile
// (`quarto render <deck> --profile reader --to live-html`), so that profile and the
// extensions it names are inputs of the deck. The daemon captures and watches what
// `scanQuartoConfigInputs` returns; before this, a commit confined to the reader
// profile or a filter it names was not watched and settled nothing until some other
// source file changed.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { deriveCourseBookSpec } from './course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots, wantsReaderCompanion } from './qmd-deck-roots.mjs'
import { scanQuartoConfigInputs } from './qmd-doc-closure.mjs'

const deps = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }

function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reader-inputs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), body)
  }
  return root
}

const deck = reader => [
  '---',
  'title: Deck',
  ...(reader === undefined ? [] : ['tlda:', `  reader: ${reader}`]),
  '---',
  '',
  '## Slide',
  '',
].join('\n')

const files = reader => ({
  '_quarto.yml': 'project:\n  type: default\n',
  '_quarto-reader.yml': 'project:\n  output-dir: _reader\nformat:\n  live-html:\n    filters:\n      - sequence\n',
  '_extensions/sequence/_extension.yml': 'title: sequence\ncontributes:\n  filters:\n    - sequence.lua\n',
  '_extensions/sequence/sequence.lua': 'return {}\n',
  'decks/deck.qmd': deck(reader),
})

test('a deck with a reader companion carries the reader profile and the filters it names', t => {
  const root = project(t, files('true'))
  const { files: inputs } = scanQuartoConfigInputs(root, 'decks/deck.qmd', deps)
  assert.ok(inputs.includes('_quarto-reader.yml'), `the reader profile is an input; got ${inputs.join(', ')}`)
  assert.ok(inputs.includes('_extensions/sequence/sequence.lua'), `the profile's filter is an input; got ${inputs.join(', ')}`)
})

for (const [label, reader] of [['without tlda.reader', undefined], ['with tlda.reader: false', 'false']]) {
  test(`a deck ${label} does not take the reader profile as an input`, t => {
    const root = project(t, files(reader))
    const { files: inputs } = scanQuartoConfigInputs(root, 'decks/deck.qmd', deps)
    assert.ok(!inputs.includes('_quarto-reader.yml'), `no reader render, no reader input; got ${inputs.join(', ')}`)
    assert.ok(!inputs.includes('_extensions/sequence/sequence.lua'))
  })
}

// A typo in the opt-in must not stop the project syncing: the daemon's capture
// walk reads it too, and a throw there fails every settle. Capture treats it as no
// reader profile and reports it; the build still refuses it with its own error.
test('a malformed tlda.reader does not throw in capture: no reader profile, and a warning naming the file and value', t => {
  const root = project(t, files('"yes"'))
  const { files: inputs, warnings } = scanQuartoConfigInputs(root, 'decks/deck.qmd', deps)
  assert.ok(!inputs.includes('_quarto-reader.yml'), `no reader profile is captured; got ${inputs.join(', ')}`)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /decks\/deck\.qmd/)
  assert.match(warnings[0], /"yes"/)
})

test('the daemon member walk carries the warning instead of throwing', async t => {
  const root = project(t, files('"yes"'))
  const { computeDiskSourceMembers } = await import('../daemon/disk-source-members.mjs')
  const members = await computeDiskSourceMembers({ sourceDir: root, configuredRoots: ['decks/deck.qmd'] })
  assert.ok(members.captureFiles.includes('decks/deck.qmd'), 'the deck itself is still captured')
  assert.ok(!members.captureFiles.includes('_quarto-reader.yml'))
  assert.equal(members.warnings.length, 1)
  assert.match(members.warnings[0], /tlda\.reader must be true or false/)
})

test('the build still refuses a malformed tlda.reader', t => {
  const root = project(t, files('"yes"'))
  assert.throws(() => wantsReaderCompanion(root, 'decks/deck.qmd'), /decks\/deck\.qmd: tlda\.reader must be true or false/)
})

// The reader profile can point outside the project (a KaTeX asset directory beside
// the checkout). Refusing that failed the daemon's watcher for the whole project, so
// the project stopped syncing. It is skipped with a warning naming the file and path.
const escaping = () => ({
  ...files('true'),
  '_quarto-reader.yml': 'project:\n  output-dir: _reader\nformat:\n  live-html:\n    html-math-method:\n      method: katex\n      url: ../katex-assets/dist/\n    filters:\n      - sequence\n',
})

test('a reader profile reference that leaves the project is skipped with a warning, and the rest is still captured', t => {
  const root = project(t, escaping())
  const { files: inputs, warnings } = scanQuartoConfigInputs(root, 'decks/deck.qmd', deps)
  assert.ok(inputs.includes('_quarto-reader.yml'), `the reader profile is still captured; got ${inputs.join(', ')}`)
  assert.ok(inputs.includes('_extensions/sequence/sequence.lua'), 'its filter is still captured')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^_quarto-reader\.yml: /)
  assert.match(warnings[0], /\.\.\/katex-assets\/dist\//)
})

test('the daemon member walk carries the escape warning and does not throw', async t => {
  const root = project(t, escaping())
  const { computeDiskSourceMembers } = await import('../daemon/disk-source-members.mjs')
  const members = await computeDiskSourceMembers({ sourceDir: root, configuredRoots: ['decks/deck.qmd'] })
  assert.ok(members.watchFiles.includes('_quarto-reader.yml'))
  assert.equal(members.warnings.length, 1)
  assert.match(members.warnings[0], /katex-assets/)
})

test('the same escape from the base config still refuses, as before', t => {
  const root = project(t, {
    ...files(undefined),
    '_quarto.yml': 'project:\n  type: default\nformat:\n  html:\n    html-math-method:\n      method: katex\n      url: ../katex-assets/dist/\n',
  })
  assert.throws(() => scanQuartoConfigInputs(root, 'decks/deck.qmd', deps), /escapes the project/)
})

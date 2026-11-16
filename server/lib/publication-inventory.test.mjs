import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { inventoryPublicationHalves, inventoryRenderedDocuments } from './publication-inventory.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function anOutput() {
  const output = mkdtempSync(join(tmpdir(), 'publication-inventory-'))
  mkdirSync(join(output, 'static/book'), { recursive: true })
  mkdirSync(join(output, 'app/book'), { recursive: true })
  writeFileSync(join(output, 'app/book/page.html'), '<h1>page</h1>')
  writeFileSync(join(output, 'static/index.html'), '<h1>index</h1>')
  return output
}

test('one half keeps the paths it always had', () => {
  const output = anOutput()
  const files = inventoryPublicationHalves(output, ['static'])
  assert.deepEqual(files, [{ path: 'index.html', size: 14, sha256: sha256('<h1>index</h1>') }])
})

test('a linked twin inventories as the file it points at', () => {
  const output = anOutput()
  symlinkSync('../../app/book/page.html', join(output, 'static/book/page.html'))
  const files = inventoryPublicationHalves(output, ['static'])
    .sort((a, b) => a.path.localeCompare(b.path))
  assert.deepEqual(files, [
    { path: 'book/page.html', size: 13, sha256: sha256('<h1>page</h1>') },
    { path: 'index.html', size: 14, sha256: sha256('<h1>index</h1>') },
  ])
})

test('two halves prefix every path with the half it came from', () => {
  const output = anOutput()
  symlinkSync('../../app/book/page.html', join(output, 'static/book/page.html'))
  const files = inventoryPublicationHalves(output, ['static', 'app'])
  const paths = files.map(file => file.path).sort()
  assert.deepEqual(paths, ['app/book/page.html', 'static/book/page.html', 'static/index.html'])
  const twin = files.find(file => file.path === 'static/book/page.html')
  assert.equal(twin.sha256, sha256('<h1>page</h1>'))
})

test('a dangling link fails naming the path rather than dropping the page', () => {
  const output = anOutput()
  symlinkSync('../nowhere/page.html', join(output, 'static/book/page.html'))
  assert.throws(() => inventoryPublicationHalves(output, ['static']), /book\/page\.html/)
})

// Inventory boundary check; the command is separately exercised on a real deck.
test('rendered inventory keeps embeds and downloads without following course navigation or source', () => {
  const output = mkdtempSync(join(tmpdir(), 'rendered-inventory-'))
  const put = (path, bytes) => {
    mkdirSync(join(output, path, '..'), { recursive: true })
    writeFileSync(join(output, path), bytes)
  }
  try {
    put('page-info.json', JSON.stringify([{ file: 'homework/one.html' }]))
    put('homework/one.html', '<iframe src="widget.html"></iframe><a href="two.html">Another item</a><a href="one.qmd">Source</a><a href="download.pdf">Download</a>')
    put('homework/two.html', '<img src="other.png">')
    put('homework/other.png', 'other item asset')
    put('homework/one.qmd', 'source excluded')
    put('homework/widget.html', '<img src="plot.svg"><a href="download.zip">Download</a>')
    put('homework/plot.svg', '<svg/>')
    put('homework/download.pdf', 'linked PDF')
    put('homework/download.zip', 'embedded download')
    put('homework/handouts/one-handout.zip', 'unlinked existing companion')
    put('homework/handouts/one-handout.pdf', 'unlinked existing companion PDF')
    const result = inventoryRenderedDocuments(output)
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.files.map(file => file.path).sort(), [
      'homework/one.html', 'homework/widget.html', 'homework/plot.svg',
      'homework/download.pdf', 'homework/download.zip',
      'homework/handouts/one-handout.zip', 'homework/handouts/one-handout.pdf',
    ].sort())
    assert.equal(result.files.find(file => file.path === 'homework/download.zip').sha256, sha256('embedded download'))
  } finally { rmSync(output, { recursive: true, force: true }) }
})

// The authoring page list names a homework's whole assignment once; a
// publication posts its student page instead and never the solutions file.
test('a homework solutions entry publishes as its student page, never as itself', () => {
  const output = mkdtempSync(join(tmpdir(), 'rendered-inventory-'))
  const put = (path, bytes) => {
    mkdirSync(join(output, path, '..'), { recursive: true })
    writeFileSync(join(output, path), bytes)
  }
  try {
    put('page-info.json', JSON.stringify([{
      file: 'homework/homework-07-solutions.html', variant: 'solutions', source: { file: 'homework/homework-07.qmd' },
    }]))
    put('homework/homework-07-solutions.html', '<div class="callout-solution">answer</div><img src="homework-07-solutions_files/plot.png">')
    put('homework/homework-07-solutions_files/plot.png', 'solutions figure')
    put('homework/homework-07.html', '<div class="callout-starter">template</div><img src="homework-07_files/plot.png">')
    put('homework/homework-07_files/plot.png', 'handout figure')
    put('homework/handouts/homework-07-handout.zip', 'student template files')
    const result = inventoryRenderedDocuments(output)
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.files.map(file => file.path).sort(), [
      'homework/homework-07.html', 'homework/homework-07_files/plot.png', 'homework/handouts/homework-07-handout.zip',
    ].sort())
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('a solutions entry with no student page in the build is refused by name', () => {
  const output = mkdtempSync(join(tmpdir(), 'rendered-inventory-'))
  try {
    writeFileSync(join(output, 'page-info.json'), JSON.stringify([{ file: 'homework/homework-07-solutions.html', variant: 'solutions' }]))
    mkdirSync(join(output, 'homework'))
    writeFileSync(join(output, 'homework/homework-07-solutions.html'), '<div class="callout-solution">answer</div>')
    assert.throws(() => inventoryRenderedDocuments(output), /homework\/homework-07\.html is not in this build; a publication never posts solutions/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('classroom inventory returns the master snapshot tuple without requiring or exposing student or solutions bytes', () => {
  const output = mkdtempSync(join(tmpdir(), 'rendered-inventory-'))
  const sourceRevision = 'b'.repeat(40)
  const page = { file: 'homework/hw-solutions.html', variant: 'solutions',
    source: { file: 'homework/hw.qmd' }, build: { sourceRevision, buildId: 'retained-1' } }
  try {
    mkdirSync(join(output, 'homework'))
    writeFileSync(join(output, page.file), '<div class="callout-solution">answer</div>')
    writeFileSync(join(output, 'page-info.json'), JSON.stringify([page]))
    assert.throws(() => inventoryRenderedDocuments(output), /student page .* is not in this build/)
    assert.deepEqual(inventoryRenderedDocuments(output, { deriveHomework: true }), {
      files: [], missing: [], homeworkInputs: [{ root: page.source.file, sourceRevision, buildId: 'retained-1' }],
    })
    writeFileSync(join(output, 'chapter.html'), '<p>Another item</p>')
    writeFileSync(join(output, 'page-info.json'), JSON.stringify([page, { file: 'chapter.html' }]))
    assert.deepEqual(inventoryRenderedDocuments(output, { deriveHomework: true }).files.map(file => file.path), ['chapter.html'])
    delete page.build.sourceRevision
    writeFileSync(join(output, 'page-info.json'), JSON.stringify([page]))
    assert.throws(() => inventoryRenderedDocuments(output, { deriveHomework: true }), /no exact build provenance/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classroomSolutionMetadata } from './classroom-solution-metadata.mjs'
import { writeRootManifests } from './root-manifests.mjs'

const htmlView = { kind: 'html-pages', capabilities: { presentation: false, sourceMapping: false, searchableText: true } }
const built = {
  version: 1, kind: 'tlda-document', source: { format: 'qmd', renderer: 'quarto', root: 'book.qmd' },
  document: { format: 'html' }, assets: [], sourceMapping: 'none', view: htmlView,
  pages: [
    { file: 'hw1.html', width: 800, height: 1000, source: { file: 'book.qmd' } },
    { file: 'hw2.html', width: 800, height: 1000, source: { file: 'book.qmd' } },
  ],
}

// A solutions project built since its project manifest stopped being stored:
// only the per-root manifests and the page listing are on disk.
function output() {
  const out = mkdtempSync(join(tmpdir(), 'solution-metadata-'))
  writeRootManifests(out, { documentRoots: [{ path: 'book.qmd', format: 'qmd' }] }, built, { paperSize: () => ({ width: 612, height: 792 }) })
  writeFileSync(join(out, 'page-info.json'), JSON.stringify(built.pages))
  assert.equal(existsSync(join(out, 'document-manifest.json')), false)
  return out
}

const onlyHw1 = file => file === 'hw1.html'
const both = file => file === 'hw1.html' || file === 'hw2.html'

test('the solution gate answers the document manifest from per-root manifests, to a reader entitled to every page', async () => {
  const outputRoot = output()
  try {
    const admitted = await classroomSolutionMetadata({ outputRoot, filePath: 'document-manifest.json', isAllowedPage: both, instructorIndex: false })
    assert.deepEqual(admitted.files, ['hw1.html', 'hw2.html'])
    const served = JSON.parse(admitted.bytes.toString('utf8'))
    assert.equal(served.kind, 'tlda-document')
    assert.deepEqual(served.pages.map(page => page.file), ['hw1.html', 'hw2.html'])
  } finally {
    rmSync(outputRoot, { recursive: true, force: true })
  }
})

test('a reader entitled to one solution page is refused a listing that names another, on both metadata paths', async () => {
  const outputRoot = output()
  try {
    for (const filePath of ['document-manifest.json', 'page-info.json']) {
      assert.equal(await classroomSolutionMetadata({ outputRoot, filePath, isAllowedPage: onlyHw1, instructorIndex: false }), null, filePath)
      assert.equal(await classroomSolutionMetadata({ outputRoot, filePath, isAllowedPage: () => false, instructorIndex: false }), null, filePath)
    }
  } finally {
    rmSync(outputRoot, { recursive: true, force: true })
  }
})

test('the course instructor sees the whole listing; the page listing is served as built; other paths and empty output are refused', async () => {
  const outputRoot = output()
  try {
    for (const filePath of ['document-manifest.json', 'page-info.json']) {
      const admitted = await classroomSolutionMetadata({ outputRoot, filePath, isAllowedPage: () => false, instructorIndex: true })
      assert.deepEqual(admitted.files, ['hw1.html', 'hw2.html'], filePath)
    }
    const listing = await classroomSolutionMetadata({ outputRoot, filePath: 'page-info.json', isAllowedPage: both, instructorIndex: false })
    assert.deepEqual(JSON.parse(listing.bytes.toString('utf8')), built.pages)
    // The index and per-root manifests are not paths this gate answers.
    for (const filePath of ['documents.json', 'documents/book.qmd.json']) {
      assert.equal(await classroomSolutionMetadata({ outputRoot, filePath, isAllowedPage: both, instructorIndex: true }), null, filePath)
    }
  } finally {
    rmSync(outputRoot, { recursive: true, force: true })
  }
  const empty = mkdtempSync(join(tmpdir(), 'solution-metadata-empty-'))
  try {
    assert.equal(await classroomSolutionMetadata({ outputRoot: empty, filePath: 'document-manifest.json', isAllowedPage: both, instructorIndex: true }), null)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

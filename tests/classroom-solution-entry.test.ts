import assert from 'node:assert/strict'
import test from 'node:test'
import { solutionEntry } from '../src/classroom/solutionEntry'

const assignment = { id: 'hw', courseId: 'course', title: 'Homework', dueAt: null,
  solutionsDocKey: 'book', bookPageFile: 'homework/example.html' }
const solution = { file: 'static/book/homework/example-solutions.html', variant: 'solutions', source: { file: 'homework/example.qmd' } }
const publicationBase = 'https://reader.example/course/'
const storeBase = 'https://store.example'
const legacyManifest = { source: { format: 'html', renderer: 'identity' }, document: { format: 'html' }, pages: [{ file: assignment.bookPageFile }] }
function reading(responses: Record<string, unknown>) {
  const requested: string[] = []
  const fetchPage: typeof fetch = async input => {
    const url = String(input); requested.push(url)
    assert.ok(Object.hasOwn(responses, url), `Unexpected document source: ${url}`)
    const value = responses[url]
    return typeof value === 'number' ? new Response('', { status: value }) : Response.json(value)
  }
  return { requested, fetchPage }
}

test('publication-owned solutions use their explicit variant, without querying the private backend', async () => {
  const reader = reading({ [publicationBase + 'manifest.json']: { documents: { book: {} } },
    [publicationBase + 'page-info.json']: [{ file: 'static/book/homework/example.html' }, solution] })
  const page = await solutionEntry(assignment, { publicationBase, storeBase, fetchPage: reader.fetchPage })
  assert.equal(page.documentKey, 'book')
  assert.equal(page.file, solution.file)
  assert.equal(page.sourceUrl, publicationBase + solution.file)
  assert.deepEqual(reader.requested, [publicationBase + 'manifest.json', publicationBase + 'page-info.json'])
})

test('an absent or ambiguous published solution never opens the handout or falls through to private storage', async () => {
  for (const pages of [[{ file: 'static/book/homework/example.html' }], [solution, { ...solution, file: 'another-solutions.html' }]]) {
    const reader = reading({ [publicationBase + 'manifest.json']: { documents: { book: {} } }, [publicationBase + 'page-info.json']: pages })
    await assert.rejects(solutionEntry(assignment, { publicationBase, storeBase, fetchPage: reader.fetchPage }), /No unique published solution/)
    assert.equal(reader.requested.length, 2)
  }
})

test('publication failures remain visible instead of switching document sources', async () => {
  const reader = reading({ [publicationBase + 'manifest.json']: 503 })
  await assert.rejects(solutionEntry(assignment, { publicationBase, storeBase, fetchPage: reader.fetchPage }), /HTTP 503/)
  assert.equal(reader.requested.length, 1)
})

test('an HTML shell masquerading as metadata reports its actual response instead of opening another source', async () => {
  let requests = 0
  const fetchPage: typeof fetch = async () => { requests++; return new Response('<!doctype html><title>Reader</title>', { headers: { 'content-type': 'text/html' } }) }
  await assert.rejects(solutionEntry(assignment, { publicationBase, storeBase, fetchPage }), /HTTP 200 with text\/html/)
  assert.equal(requests, 1)
})

test('published solution metadata cannot direct the reader outside its configured publication', async () => {
  for (const file of ['../../outside.html', '..%2f..%2foutside.html', 'https://other.example/solution.html', 'page.html?token=secret']) {
    const reader = reading({ [publicationBase + 'manifest.json']: { documents: { book: {} } },
      [publicationBase + 'page-info.json']: [{ ...solution, file }] })
    await assert.rejects(solutionEntry(assignment, { publicationBase, storeBase, fetchPage: reader.fetchPage }), /outside this published reader/)
  }
})

test('native private solutions retain their document and exact one-page HTML entry', async () => {
  const reader = reading({ [publicationBase + 'manifest.json']: { documents: { other: {} } },
    [storeBase + '/docs/book/page-info.json']: [{ file: assignment.bookPageFile, title: 'Existing solution' }],
    [storeBase + '/docs/book/document-manifest.json']: legacyManifest })
  const page = await solutionEntry(assignment, { publicationBase, storeBase, fetchPage: reader.fetchPage })
  assert.equal(page.file, assignment.bookPageFile)
  assert.equal(page.sourceUrl, undefined)
})

test('native QMD solutions select the recorded variant while keeping the original annotation document identity', async () => {
  const reader = reading({ [storeBase + '/docs/book/page-info.json']: [{ file: assignment.bookPageFile }, solution] })
  const page = await solutionEntry(assignment, { storeBase, fetchPage: reader.fetchPage })
  assert.equal(page.file, solution.file)
  assert.equal(page.documentKey, assignment.solutionsDocKey)
  assert.equal(page.sourceUrl, undefined)
})

test('an explicitly open private document keeps its source even if the publication uses the same document name', async () => {
  const reader = reading({ [storeBase + '/docs/book/page-info.json']: [{ file: assignment.bookPageFile }],
    [storeBase + '/docs/book/document-manifest.json']: legacyManifest })
  const page = await solutionEntry(assignment, { publicationBase, privateDocument: 'book', storeBase, fetchPage: reader.fetchPage })
  assert.equal(page.file, assignment.bookPageFile)
  assert.equal(page.sourceUrl, undefined)
  assert.deepEqual(reader.requested, [storeBase + '/docs/book/page-info.json', storeBase + '/docs/book/document-manifest.json'])
})

test('native QMD handout-only metadata never supplies the missing private solution', async () => {
  for (const page of [{ file: assignment.bookPageFile }, { file: assignment.bookPageFile, source: { file: 'homework/example.qmd' } }]) {
    const reader = reading({ [storeBase + '/docs/book/page-info.json']: [page],
      [storeBase + '/docs/book/document-manifest.json']: { source: { format: 'qmd', renderer: 'quarto' }, document: { format: 'html' }, pages: [page] } })
    await assert.rejects(solutionEntry(assignment, { storeBase, fetchPage: reader.fetchPage }), /recorded solution page is not available/)
  }
})

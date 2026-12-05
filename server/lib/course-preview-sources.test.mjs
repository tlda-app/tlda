import test from 'node:test'
import assert from 'node:assert/strict'
import { readAcceptedCourseSources } from './course-preview-sources.mjs'

const revision = 'a'.repeat(40)
function acceptedSources({ changed = false, related = true, rootIndex = false } = {}) {
  const calls = []
  const records = [
    { name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }], ...(related ? { pickerParent: rootIndex ? null : 'course' } : {}) },
    { name: 'homework-06', documentRoots: [{ path: 'homework/homework-06.qmd', format: 'qmd' }], pickerParent: rootIndex ? 'index' : 'course' },
    { name: 'homework-06-solutions', documentRoots: [{ path: 'homework/homework-06-solutions.qmd', format: 'qmd' }], pickerParent: rootIndex ? 'index' : 'course' },
    { name: 'other', documentRoots: [{ path: 'chapters/other.qmd', format: 'qmd' }], pickerParent: 'another-course' },
    { name: 'unbound', documentRoots: [{ path: 'chapters/unbound.qmd', format: 'qmd' }] },
    { name: 'outside', documentRoots: [{ path: 'chapters/outside.qmd', format: 'qmd' }], pickerParent: null },
  ]
  return { calls, fetchImpl: async url => {
    const path = new URL(url).pathname
    calls.push(path)
    if (path === '/api/projects') return Response.json({ projects: records })
    if (path.endsWith('/source-head')) return Response.json({ revision })
    if (path.includes('/source/')) return new Response('---\nready: false\n---\nCurrent accepted lesson', {
      headers: { 'x-tlda-source-revision': changed ? 'b'.repeat(40) : revision },
    })
    throw new Error(`Unexpected request ${path}`)
  } }
}

test('Preview selects checkout siblings for an item index and checkout children for a root index', async () => {
  for (const rootIndex of [false, true]) {
    const io = acceptedSources({ rootIndex })
    const result = await readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: 'test-only',
      boundProjects: null, previewCourse: 'index', fetchImpl: io.fetchImpl })
    assert.deepEqual(result.previewRoots, ['homework/homework-06.qmd'])
    assert.match(result.sources['homework/homework-06.qmd'], /ready: false/)
    assert.ok(result.sources['index.qmd'])
    assert.ok(!io.calls.some(path => /\/(?:other|unbound|outside)\//.test(path)))
  }
})

test('Preview refuses to guess a course or read a moving accepted source', async () => {
  for (const [options, error] of [[{ related: false }, /no unambiguous checkout relationship/], [{ changed: true }, /changed revision/]]) {
    const io = acceptedSources(options)
    await assert.rejects(readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: 'test-only',
      boundProjects: null, previewCourse: 'index', fetchImpl: io.fetchImpl }), error)
  }
})

test('normal server admission works without a bearer and a gated server still refuses', async () => {
  const io = acceptedSources()
  const fetchImpl = async (url, options) => {
    assert.deepEqual(options.headers, {}, 'no invented or empty bearer')
    return io.fetchImpl(url, options)
  }
  const result = await readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: null,
    boundProjects: null, previewCourse: 'index', fetchImpl })
  assert.deepEqual(result.previewRoots, ['homework/homework-06.qmd'])
  let requests = 0
  await assert.rejects(readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: null,
    previewCourse: 'index', fetchImpl: async () => { requests++; return new Response('Unauthorized', { status: 401 }) } }), /project read returned HTTP 401/)
  assert.equal(requests, 1, 'an admission refusal stops before reading any source')
})

// The course project was renamed (index -> qtm285-book) and `index` stayed as an
// archived item under it. A member is named by its file, so the course's own
// index.qmd resolved to that archived item and was dropped: every preview pass
// refused "Course index differs" from Nov 21 on.
test('the course project\'s own index.qmd is the course root, whatever the course project is called', async () => {
  const records = [
    { name: 'qtm285-book', documentRoots: [{ path: 'index.qmd', format: 'qmd' }], pickerParent: null },
    { name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }], pickerParent: 'qtm285-book', archived: true },
    { name: 'validity-dec01', documentRoots: [{ path: 'decks/validity-dec01.qmd', format: 'qmd' }], pickerParent: 'qtm285-book' },
  ]
  for (const previewCourse of ['qtm285-book', 'index']) {
    const calls = []
    const fetchImpl = async url => {
      const path = new URL(url).pathname
      calls.push(path)
      if (path === '/api/projects') return Response.json({ projects: records })
      if (path.endsWith('/source-head')) return Response.json({ revision })
      if (path.includes('/source/')) return new Response(`source of ${path}`, { headers: { 'x-tlda-source-revision': revision } })
      throw new Error(`Unexpected request ${path}`)
    }
    const result = await readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: null, boundProjects: null, previewCourse, fetchImpl })
    assert.equal(result.sources['index.qmd'], 'source of /api/projects/qtm285-book/source/index.qmd', `${previewCourse}: the course root comes from the course project`)
    assert.ok(result.sources['decks/validity-dec01.qmd'])
    assert.deepEqual(result.previewRoots, ['decks/validity-dec01.qmd'], `${previewCourse}: the course root is not a preview member`)
    assert.ok(!calls.includes('/api/projects/index/source/index.qmd'), 'the archived item is not read')
  }
})

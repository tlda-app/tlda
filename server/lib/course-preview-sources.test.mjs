import test from 'node:test'
import assert from 'node:assert/strict'
import { readAcceptedCourseSources } from './course-preview-sources.mjs'

const revision = 'a'.repeat(40)
function acceptedSources({ changed = false, associated = true } = {}) {
  const calls = []
  const records = [
    { name: 'index', mainFile: 'index.qmd', parentProject: associated ? 'course' : null },
    { name: 'homework-06', mainFile: 'homework/homework-06.qmd', parentProject: 'course' },
    { name: 'homework-06-solutions', mainFile: 'homework/homework-06-solutions.qmd', parentProject: 'course' },
    { name: 'other', mainFile: 'chapters/other.qmd', parentProject: 'another-course' },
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

test('Preview reads unready associated members without admitting other courses or solution roots', async () => {
  const io = acceptedSources()
  const result = await readAcceptedCourseSources({ serverUrl: 'https://source.invalid', token: 'test-only',
    boundProjects: null, previewCourse: 'index', fetchImpl: io.fetchImpl })
  assert.deepEqual(result.previewRoots, ['homework/homework-06.qmd'])
  assert.match(result.sources['homework/homework-06.qmd'], /ready: false/)
  assert.ok(!io.calls.some(path => path.includes('/other/')))
})

test('Preview refuses to guess a course or read a moving accepted source', async () => {
  for (const [options, error] of [[{ associated: false }, /no parent association/], [{ changed: true }, /changed revision/]]) {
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

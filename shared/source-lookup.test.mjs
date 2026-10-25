import test from 'node:test'
import assert from 'node:assert/strict'
import { NO_SOURCE_LOOKUP_MESSAGE, projectHasSourceLookup, sourceLookupProblem } from './source-lookup.mjs'

const latex = { renderer: 'latex', buildStatus: 'success', lastBuild: '2026-10-25T05:00:00Z' }
const fetchers = (project, lookup) => ({
  fetchProject: async () => (project instanceof Error ? Promise.reject(project) : project),
  fetchLookup: async () => (lookup instanceof Error ? Promise.reject(lookup) : lookup),
})
const neverRead = { status: 200, get body() { throw new Error('the lookup of a non-LaTeX document was read') } }

test('only a known non-LaTeX renderer is reported as having no source lookup', async () => {
  for (const renderer of ['quarto', 'markdown', 'identity']) {
    assert.equal(await sourceLookupProblem('deck', fetchers({ status: 200, body: { renderer } }, neverRead)), NO_SOURCE_LOOKUP_MESSAGE)
    assert.equal(projectHasSourceLookup({ renderer }), false)
  }
  assert.equal(projectHasSourceLookup({ renderer: 'latex' }), true)
  assert.equal(projectHasSourceLookup({}), true, 'no recorded renderer predates the field and is LaTeX')
})

test('a LaTeX document whose lookup is not built says so, with its build, never "not LaTeX-rendered"', async () => {
  for (const lookup of [{ status: 204 }, { status: 404, body: { error: 'Not found' } }, { status: 200 }]) {
    const problem = await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, lookup))
    assert.match(problem, /^"paper" is LaTeX-rendered but has no source lookup yet \(HTTP \d+; last build success at 2026-10-25T05:00:00Z\)$/)
  }
  const unbuilt = await sourceLookupProblem('paper', fetchers({ status: 200, body: { renderer: 'latex' } }, { status: 204 }))
  assert.match(unbuilt, /it has no recorded build/)
})

test('an empty lines map is no lookup', async () => {
  const problem = await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, { status: 200, body: { lines: {} } }))
  assert.match(problem, /^"paper" is LaTeX-rendered but its source lookup is empty/)
  const noLines = await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, { status: 200, body: { pages: 3 } }))
  assert.match(noLines, /is not a lookup: it has no lines/)
})

test('fetch failures are reported as the failure: HTTP status or the error itself', async () => {
  assert.equal(await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, { status: 401, body: { error: 'Unauthorized' } })),
    'could not read the source lookup of "paper": HTTP 401')
  assert.equal(await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, new Error('fetch failed'))),
    'could not read the source lookup of "paper": fetch failed')
  assert.match(await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, new SyntaxError('Unexpected token < in JSON'))),
    /could not read the source lookup of "paper": Unexpected token/)
  assert.equal(await sourceLookupProblem('paper', fetchers({ status: 401, body: { error: 'Unauthorized' } }, neverRead)),
    'could not read project "paper" to place the mark: HTTP 401')
  assert.equal(await sourceLookupProblem('paper', fetchers(new Error('ECONNREFUSED'), neverRead)),
    'could not read project "paper" to place the mark: ECONNREFUSED')
})

test('a LaTeX document with a lookup has no problem', async () => {
  assert.equal(await sourceLookupProblem('paper', fetchers({ status: 200, body: latex }, { status: 200, body: { lines: { 12: { page: 1, x: 1, y: 2 } } } })), null)
})

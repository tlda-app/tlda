import test from 'node:test'
import assert from 'node:assert/strict'
import { NO_SOURCE_LOOKUP_MESSAGE, projectHasSourceLookup, readSourceLookup, lineInLookup } from './source-lookup.mjs'

const latex = { renderer: 'latex', buildStatus: 'success', lastBuild: '2026-10-25T05:00:00Z' }
const fetchers = (project, lookup) => ({
  fetchProject: async () => (project instanceof Error ? Promise.reject(project) : project),
  fetchLookup: async () => (lookup instanceof Error ? Promise.reject(lookup) : lookup),
})
const neverRead = { status: 200, get body() { throw new Error('the lookup of a non-LaTeX document was read') } }
const problemOf = async (name, project, lookup) => (await readSourceLookup(name, fetchers(project, lookup))).problem

test('only a known non-LaTeX renderer is reported as having no source lookup', async () => {
  for (const renderer of ['quarto', 'markdown', 'identity']) {
    assert.equal(await problemOf('deck', { status: 200, body: { renderer } }, neverRead), NO_SOURCE_LOOKUP_MESSAGE)
    assert.equal(projectHasSourceLookup({ renderer }), false)
  }
  assert.equal(projectHasSourceLookup({ renderer: 'latex' }), true)
  assert.equal(projectHasSourceLookup({}), true, 'no recorded renderer predates the field and is LaTeX')
})

test('a LaTeX document whose lookup is not built says so, with its build, never "not LaTeX-rendered"', async () => {
  for (const lookup of [{ status: 204 }, { status: 404, body: { error: 'Not found' } }, { status: 404, parseError: 'Unexpected token <' }, { status: 200 }]) {
    assert.match(await problemOf('paper', { status: 200, body: latex }, lookup),
      /^"paper" is LaTeX-rendered but has no source lookup yet \(HTTP \d+; last build success at 2026-10-25T05:00:00Z\)$/)
  }
  assert.match(await problemOf('paper', { status: 200, body: { renderer: 'latex' } }, { status: 204 }), /it has no recorded build/)
})

test('an empty lines map is no lookup', async () => {
  assert.match(await problemOf('paper', { status: 200, body: latex }, { status: 200, body: { lines: {} } }), /^"paper" is LaTeX-rendered but its source lookup is empty/)
  assert.match(await problemOf('paper', { status: 200, body: latex }, { status: 200, body: { pages: 3 } }), /is not a lookup: it has no lines/)
})

test('fetch failures are reported as the failure: HTTP status or the error itself', async () => {
  assert.equal(await problemOf('paper', { status: 200, body: latex }, { status: 401, body: { error: 'Unauthorized' } }),
    'could not read the source lookup of "paper": HTTP 401')
  assert.equal(await problemOf('paper', { status: 200, body: latex }, new Error('fetch failed')),
    'could not read the source lookup of "paper": fetch failed')
  assert.equal(await problemOf('paper', { status: 401, body: { error: 'Unauthorized' } }, neverRead),
    'could not read project "paper" to place the mark: HTTP 401')
  assert.equal(await problemOf('paper', new Error('ECONNREFUSED'), neverRead),
    'could not read project "paper" to place the mark: ECONNREFUSED')
})

test('a non-JSON error body keeps its HTTP status', async () => {
  // A proxy's HTML 401 or 503 page: the status is the fact, not the parse failure.
  assert.equal(await problemOf('paper', { status: 200, body: latex }, { status: 503, parseError: 'Unexpected token <' }),
    'could not read the source lookup of "paper": HTTP 503')
  assert.equal(await problemOf('paper', { status: 401, parseError: 'Unexpected token <' }, neverRead),
    'could not read project "paper" to place the mark: HTTP 401')
  assert.match(await problemOf('paper', { status: 200, body: latex }, { status: 200, parseError: 'Unexpected token <' }),
    /HTTP 200 but the body is not JSON \(Unexpected token <\)/)
})

test('cold cache: an arrow on a LaTeX project takes its endpoints from the lookup just read', async () => {
  const lines = { 12: { page: 1, x: 10, y: 20, content: 'a' }, 'intro.tex:30': { page: 2, x: 5, y: 6, content: 'b' } }
  const { problem, lookup } = await readSourceLookup('paper', fetchers({ status: 200, body: latex }, { status: 200, body: { lines, meta: { texFile: 'main.tex' } } }))
  assert.equal(problem, null)
  assert.deepEqual(lineInLookup(lookup, 12), { page: 1, x: 10, y: 20, content: 'a', texFile: 'main.tex' })
  assert.deepEqual(lineInLookup(lookup, 30, 'chapters/intro.tex'), { page: 2, x: 5, y: 6, content: 'b', texFile: 'main.tex' })
  assert.equal(lineInLookup(lookup, 99), null)
})

const twoTargets = [
  { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
  { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
]
const multiFetchers = (projectBody, byTexBase) => ({
  fetchProject: async () => ({ status: 200, body: projectBody }),
  fetchLookup: async (name, texBase) => byTexBase[texBase],
})

test('a two-root project reads every target lookup, primary first', async () => {
  const bodies = {
    manuscript: { status: 200, body: { lines: { 12: { page: 1, x: 1, y: 1, content: 'a' } }, meta: {} } },
    supplementary_appendix: { status: 200, body: { lines: { 7: { page: 1, x: 2, y: 2, content: 'b' } }, meta: {} } },
  }
  const { problem, lookup, lookups } = await readSourceLookup('paper',
    multiFetchers({ ...latex, targets: twoTargets }, bodies))
  assert.equal(problem, null)
  assert.equal(lookup, bodies.manuscript.body, 'legacy lookup stays the primary body')
  assert.deepEqual(lookups.map(l => l.texBase), ['manuscript', 'supplementary_appendix'])
  assert.equal(lookups[1].pages, 5)
})

test('one usable root carries the project; none usable names every fetch outcome', async () => {
  const bodies = {
    manuscript: { status: 404 },
    supplementary_appendix: { status: 200, body: { lines: { 7: { page: 1, x: 2, y: 2, content: 'b' } }, meta: {} } },
  }
  const partial = await readSourceLookup('paper', multiFetchers({ ...latex, targets: twoTargets }, bodies))
  assert.equal(partial.problem, null)
  assert.deepEqual(partial.lookups.map(l => l.texBase), ['supplementary_appendix'])
  const none = await readSourceLookup('paper', multiFetchers({ ...latex, targets: twoTargets },
    { manuscript: { status: 404 }, supplementary_appendix: { status: 200, body: { lines: {} } } }))
  assert.match(none.problem, /^"paper" is LaTeX-rendered but has no usable source lookup \(checked manuscript-lookup\.json: HTTP 404, no lookup yet; supplementary_appendix-lookup\.json: HTTP 200, empty; last build success at 2026-10-25T05:00:00Z\)$/)
  assert.equal(none.lookup, null)
  assert.deepEqual(none.lookups, [])
})

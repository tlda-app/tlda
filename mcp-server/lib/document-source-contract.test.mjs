import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDocumentReader } from './document-reader.mjs'
import { SOURCE_TOOL } from './document-tools.mjs'

// Routing controls, not rendered-surface acceptance. Every unexpected route
// fails, including a fallback to another repository after a missing version.
const project = 'source-contract'
const file = 'main.tex'
const version = '1040302'
const sourceRevision = 'a'.repeat(40)
const base = `/api/projects/${project}`
const historyUrl = `${base}/history/shadow/source?version=${version}&file=${file}`
const sourceUrl = `${base}/source/${file}`
function readerFor(sourceRoute, response) {
  const calls = []
  const reader = createDocumentReader({ serverFetch: async (url, options) => {
    calls.push(url)
    if (url === base) return { mainFile: file, documentRoots: [file] }
    assert.equal(url, sourceRoute, 'selected source namespace must not change')
    return response(options)
  } })
  return { reader, calls }
}

test('history version selects recorded snapshot bytes with or without structured identity', async () => {
  for (const withIdentity of [false, true]) {
    const f = readerFor(historyUrl, () => ({ version, content: 'old first\nold second\nold third' }))
    const result = await f.reader.readSource({ project, version, startLine: 2, lines: 1 }, { withIdentity })
    assert.ok(!result.isError, JSON.stringify(result.content))
    assert.match(result.content[0].text, /@1040302.*lines 2–2 of 3/)
    assert.match(result.content[0].text, /\nold second\n/)
    if (withIdentity) {
      assert.equal(result.structuredContent.version, version)
      assert.equal(Object.hasOwn(result.structuredContent, 'sourceRevision'), false)
      assert.equal(result.structuredContent.content, 'old second')
    }
    assert.deepEqual(f.calls, [base, historyUrl])
  }
})

test('current source retains the revision supplied by the source response', async () => {
  const f = readerFor(sourceUrl, options => {
    assert.equal(options.raw, true)
    return new Response('current first\ncurrent second', { headers: { 'X-TLDA-Source-Revision': sourceRevision } })
  })
  const result = await f.reader.readSource({ project, lines: 1 }, { withIdentity: true })
  assert.equal(result.structuredContent.sourceRevision, sourceRevision)
  assert.equal(result.structuredContent.content, 'current first')
  assert.deepEqual(f.calls, [base, sourceUrl])
})

test('explicit source pin uses only the checkout revision route, independent of output identity', async () => {
  for (const withIdentity of [false, true]) {
    const pinnedUrl = `${sourceUrl}?revision=${sourceRevision}`
    const f = readerFor(pinnedUrl, options => {
      assert.equal(options.raw, true)
      return new Response('pinned bytes', { headers: { 'X-TLDA-Source-Revision': sourceRevision } })
    })
    const result = await f.reader.readSource({ project, sourceRevision }, { withIdentity })
    assert.ok(!result.isError, JSON.stringify(result.content))
    assert.match(result.content[0].text, /pinned bytes/)
    assert.match(result.content[0].text, new RegExp(`revision ${sourceRevision}`))
    if (withIdentity) assert.equal(result.structuredContent.sourceRevision, sourceRevision)
    assert.deepEqual(f.calls, [base, pinnedUrl])
  }
})

test('missing history refuses without retrying the source checkout', async () => {
  const f = readerFor(historyUrl, () => { throw new Error('snapshot not found') })
  const result = await f.reader.readSource({ project, version })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /snapshot not found/)
  assert.deepEqual(f.calls, [base, historyUrl])
})

test('conflicting version selectors refuse before fetching project or source', async () => {
  const f = readerFor(null, () => assert.fail('must not fetch'))
  const result = await f.reader.readSource({ project, version, sourceRevision })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not both/)
  assert.deepEqual(f.calls, [])
  assert.match(SOURCE_TOOL.inputSchema.properties.version.description, /snapshot-history/)
  assert.match(SOURCE_TOOL.inputSchema.properties.sourceRevision.description, /owning checkout/)
})

test('an empty or invalid source pin refuses instead of reading current source', async () => {
  const f = readerFor(null, () => assert.fail('must not fetch'))
  for (const sourceRevision of ['', null, 'main']) {
    const result = await f.reader.readSource({ project, sourceRevision })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /sourceRevision must be/)
  }
  assert.deepEqual(f.calls, [])
})

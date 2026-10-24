import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDocumentReader } from './document-reader.mjs'
import { RESOLUTION_PRESETS, sha256Hex } from './deck-capture.mjs'
import { CHAPTER_CANDIDATES, chapterViewIdentity, chapterViewArtifactId,
  chapterViewRecordPath, extractMeasurementBridge, normalizeViewSelection } from './document-view.mjs'

const project = 'companion-fixture'
const heading = 'Two ways to get two groups'
const file = '_assets/build-one/reader/decks/deck.html'
const companion = { kind: 'reader', root: 'decks/deck.qmd', file,
  sourceRevision: 'rendered-revision', buildId: 'build-one' }
const primary = { file: 'decks/deck.html', slides: [{ title: 'Deck' }],
  source: { file: companion.root }, build: { sourceRevision: companion.sourceRevision, buildId: companion.buildId } }
const html = `<html><body><h2>${heading}</h2><script>/* tlda-measure-rendered-lines fixture */</script></body></html>`

function fixture(t, { sidecar = companion, sidecarError = null, pages = [primary], pinRenderedRevision = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'reader-selection-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const requests = []
  const info = { pages: pages.length, pageInfo: structuredClone(pages), sourceRevision: 'newer-unrendered-revision' }
  // A cached capture fixture exercises the real selector, identity checks and
  // returned view result without launching a browser or touching a live session.
  const driver = 'throw new Error("unexpected cold capture in selection fixture")'
  mkdirSync(join(dir, 'cli/lib'), { recursive: true })
  writeFileSync(join(dir, 'cli/lib/document-view-capture.mjs'), driver)
  const selection = normalizeViewSelection({ heading }).selection
  const identity = chapterViewIdentity({ project, pageFile: file, sourceFile: companion.root,
    sourceRevision: companion.sourceRevision, buildId: companion.buildId,
    pageSha: sha256Hex(html), bridgeSha: sha256Hex(extractMeasurementBridge(html)),
    runnerSha: sha256Hex(driver), candidates: CHAPTER_CANDIDATES, selection,
    capture: { ...RESOLUTION_PRESETS.full } })
  const artifactId = chapterViewArtifactId(identity)
  const pngDir = join(dir, 'capture')
  mkdirSync(pngDir)
  writeFileSync(join(pngDir, 'capture.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ioAAAAASUVORK5CYII=', 'base64'))
  writeFileSync(join(pngDir, 'result.json'), JSON.stringify({
    identity: { ...identity, pageBytes: identity.pageSha }, selection,
    blocks: [{ tag: 'h2', text: heading }], png: 'capture.png',
  }))
  writeFileSync(chapterViewRecordPath(dir, 'fixture'), JSON.stringify({ captures: {
    [artifactId]: { identity, artifactId, pngDir, capturedAt: '2026-01-01T00:00:00Z' },
  } }))
  const reader = createDocumentReader({ configDir: dir, projectRoot: dir, environment: 'fixture',
    serverUrl: 'http://fixture.invalid', pinRenderedRevision,
    serverFetch: async path => {
      requests.push(path)
      if (path === `/api/projects/${project}?include=page-info`) return info
      if (path === `/docs/${project}/reader-companion.json`) {
        if (sidecarError) throw sidecarError
        return sidecar
      }
      if (path === `/docs/${project}/${file}`) return html
      if (path === `/docs/${project}/${primary.file}`) return '<html><body><div class="reveal"><div class="slides"><section class="slide"><h1>Deck</h1></section></div></div></body></html>'
      if (path === `/api/projects/${project}/files`) return { documents: [] }
      throw new Error(`unexpected fetch: ${path}`)
    } })
  return { reader, requests, info }
}

test('native view selects the exact retained companion and pins its rendered revision', async t => {
  for (const pinRenderedRevision of [false, true]) {
    for (const explicit of [false, true]) await t.test(`pin=${pinRenderedRevision}, file=${explicit}`, async t => {
      const f = fixture(t, { pinRenderedRevision })
      const result = await f.reader.runView({ project, heading, ...(explicit ? { file } : {}) })
      assert.equal(result.isError, undefined, JSON.stringify(result.content))
      assert.equal(result.content[1].type, 'image')
      assert.match(result.content[0].text, /Two ways to get two groups/)
      assert.equal(result.provenance.identity.pageFile, file)
      assert.equal(result.provenance.identity.sourceFile, companion.root)
      assert.equal(result.provenance.identity.sourceRevision, companion.sourceRevision)
      assert.equal(result.provenance.identity.buildId, companion.buildId)
      assert.deepEqual(f.info.pageInfo, [primary], 'companion never becomes a primary page')
      assert.equal(f.requests.includes(`/api/projects/${project}/files`), false)
    })
  }
})

test('mismatched or escaping companion metadata refuses before fetching HTML', async t => {
  for (const patch of [{ sourceRevision: 'stale' }, { buildId: 'other' }, { root: 'other.qmd' },
    { file: '_assets/build-one/reader/../../outside.html' }]) await t.test(JSON.stringify(patch), async t => {
    const f = fixture(t, { sidecar: { ...companion, ...patch } })
    const result = await f.reader.runView({ project, file, heading })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /companion.*(provenance|match)/i)
    assert.equal(f.requests.some(path => path.endsWith('.html')), false)
  })
})

test('only the sidecar exact file is selectable; arbitrary reader-directory HTML stays refused', async t => {
  const f = fixture(t)
  const result = await f.reader.runView({ project, file: '_assets/build-one/reader/other.html', heading })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /no served HTML page/)
  assert.equal(f.requests.some(path => path.endsWith('.html')), false)
})

test('missing companion keeps the ordinary deck refusal; other sidecar failures are explicit', async t => {
  for (const status of [404, 403, 500]) await t.test(String(status), async t => {
    const f = fixture(t, { sidecarError: Object.assign(new Error(`fixture HTTP ${status}`), { status }) })
    const result = await f.reader.runView({ project, heading })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, status === 404 ? /deck page uses deck selectors/ : /cannot resolve reader companion/)
  })
})

test('explicit ordinary document selection and multi-primary projects do not read the companion sidecar', async t => {
  const ordinary = fixture(t)
  await ordinary.reader.runView({ project, file: 'outline.html', heading })
  assert.equal(ordinary.requests.some(path => path.endsWith('reader-companion.json')), false)
  const multiple = fixture(t, { pages: [primary, { ...primary, file: 'other.html' }] })
  await multiple.reader.runView({ project, file, heading })
  assert.equal(multiple.requests.some(path => path.endsWith('reader-companion.json')), false)
})

test('deck selectors still resolve the primary without consulting the reader sidecar', async t => {
  const f = fixture(t)
  // Out-of-range selection stops before capture but crosses primary resolution.
  const result = await f.reader.runView({ project, range: '99' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /deck_read:/)
  assert.ok(f.requests.includes(`/docs/${project}/${primary.file}`))
  assert.equal(f.requests.some(path => path.endsWith('reader-companion.json')), false)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDocumentReader } from './document-reader.mjs'
import { tldaFetch } from '../../shared/http-client.mjs'
import { getServerUrl, getActiveEnvName } from '../../shared/config.mjs'
import { createHash } from 'node:crypto'

const sourceProject = process.env.TLDA_READER_LIVE_SOURCE_PROJECT
const historyVersion = process.env.TLDA_READER_LIVE_HISTORY_VERSION
test('recorded history and current source read through their existing app endpoints', { skip: !sourceProject || !historyVersion, timeout: 30000 }, async () => {
  const file = process.env.TLDA_READER_LIVE_SOURCE_FILE
  assert.ok(file, 'Specify the project-relative source file')
  const reader = createDocumentReader({ serverFetch: tldaFetch })
  const history = await reader.readSource({ project: sourceProject, file, version: historyVersion, lines: 12 }, { withIdentity: true })
  assert.ok(!history.isError, JSON.stringify(history.content))
  const recorded = await tldaFetch(`/api/projects/${encodeURIComponent(sourceProject)}/history/shadow/source?version=${encodeURIComponent(historyVersion)}&file=${encodeURIComponent(file)}`)
  assert.equal(history.structuredContent.version, recorded.version)
  assert.equal(Object.hasOwn(history.structuredContent, 'sourceRevision'), false)
  assert.equal(history.structuredContent.content, recorded.content.split('\n').slice(0, 12).join('\n'))
  const current = await reader.readSource({ project: sourceProject, file, lines: 12 }, { withIdentity: true })
  assert.ok(!current.isError, JSON.stringify(current.content))
  const response = await tldaFetch(`/api/projects/${encodeURIComponent(sourceProject)}/source/${encodeURIComponent(file)}`, { raw: true })
  assert.equal(response.status, 200)
  assert.equal(current.structuredContent.sourceRevision, response.headers.get('X-TLDA-Source-Revision'))
  assert.equal(current.structuredContent.content, (await response.text()).split('\n').slice(0, 12).join('\n'))
})

test('pinned source reads resolve the owning project revision', { skip: !sourceProject, timeout: 30000 }, async () => {
  const file = process.env.TLDA_READER_LIVE_SOURCE_FILE
  const sourceRevision = process.env.TLDA_READER_LIVE_SOURCE_REVISION
  assert.ok(file && sourceRevision, 'Specify the project-relative source file and immutable revision')
  const reader = createDocumentReader({ serverFetch: tldaFetch })
  const result = await reader.readSource({ project: sourceProject, file, sourceRevision, lines: 12 }, { withIdentity: true })
  assert.ok(!result.isError, JSON.stringify(result.content))
  const response = await tldaFetch(`/api/projects/${encodeURIComponent(sourceProject)}/source/${encodeURIComponent(file)}?revision=${encodeURIComponent(sourceRevision)}`, { raw: true })
  assert.equal(response.status, 200)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(result.structuredContent.sourceRevision, sourceRevision)
  assert.equal(result.structuredContent.sourceRevision, response.headers.get('X-TLDA-Source-Revision'))
  assert.equal(result.structuredContent.content, bytes.toString('utf8').split('\n').slice(0, 12).join('\n'))
  if (process.env.TLDA_READER_LIVE_SOURCE_SHA256) {
    assert.equal(createHash('sha256').update(bytes).digest('hex'), process.env.TLDA_READER_LIVE_SOURCE_SHA256)
  }
})

// Explicit opt-in: read real served teaching content through the app pipeline.
// No substitute HTML, build, source checkout or project is assembled here.
const project = process.env.TLDA_READER_LIVE_PROJECT
test('shared reader captures real served chapter state and deck fragments with their rendered revisions', { skip: !project, timeout: 180000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reader-live-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const reader = createDocumentReader({ serverFetch: tldaFetch, serverUrl: getServerUrl(), configDir: root,
    environment: getActiveEnvName(), projectRoot: fileURLToPath(new URL('../../', import.meta.url)), pinRenderedRevision: true })
  const source = await reader.readSource({ project, lines: 12 }, { withIdentity: true })
  assert.ok(!source.isError, JSON.stringify(source.content))
  assert.match(source.structuredContent.sourceRevision, /^[a-f0-9]{40}$/)
  const raw = await tldaFetch(`/api/projects/${project}/source/${encodeURIComponent(source.structuredContent.file)}`, { raw: true })
  assert.equal(source.structuredContent.sourceRevision, raw.headers.get('X-TLDA-Source-Revision'))
  assert.equal(source.structuredContent.content, (await raw.text()).split('\n').slice(0, 12).join('\n'))
  const keepImages = (label, result) => {
    assert.ok(!result.isError, JSON.stringify(result.content.filter(block => block.type === 'text')))
    const images = result.content.filter(block => block.type === 'image')
    assert.ok(images.length > 0)
    if (process.env.TLDA_READER_EVIDENCE_DIR) {
      mkdirSync(process.env.TLDA_READER_EVIDENCE_DIR, { recursive: true })
      for (const [index, image] of images.entries()) writeFileSync(join(process.env.TLDA_READER_EVIDENCE_DIR, `${label}-${index + 1}.png`), Buffer.from(image.data, 'base64'))
    }
    t.diagnostic(`${label}: ${images.length} image(s), source ${result.provenance.identity.sourceRevision}, build ${result.provenance.identity.buildId}`)
    return images
  }
  const info = await tldaFetch(`/api/projects/${project}?include=page-info`)
  const chapter = await reader.runView({ project, heading: process.env.TLDA_READER_LIVE_HEADING, state: { hover: 1 } })
  keepImages('chapter-hover', chapter)
  assert.equal(chapter.provenance.identity.sourceRevision, info.pageInfo[0].build.sourceRevision)
  assert.equal(chapter.provenance.observedState.hover.index, 1)
  assert.ok(chapter.provenance.observedState.hover.tooltipText)
  const deckProject = process.env.TLDA_READER_LIVE_DECK
  assert.ok(deckProject, 'Specify a real teaching deck')
  const resolved = await reader.resolveDeckForRead(deckProject)
  const slide = resolved.slides.findIndex(slide => slide.frames > 1)
  assert.ok(slide >= 0, 'Deck must have an actual fragmented slide')
  const deck = await reader.runView({ project: deckProject, range: String(slide + 1), fragments: '1-2', resolution: 'half' })
  assert.equal(keepImages('deck-fragments', deck).length, 2)
  const deckInfo = await tldaFetch(`/api/projects/${deckProject}?include=page-info`)
  assert.equal(deck.provenance.identity.sourceRevision, deckInfo.pageInfo[0].build.sourceRevision)
  t.diagnostic(`deck current accepted source ${deckInfo.sourceRevision}; rendered source ${deck.provenance.identity.sourceRevision}`)
  if (process.env.TLDA_READER_LIVE_DRIFT_DECK) {
    const name = process.env.TLDA_READER_LIVE_DRIFT_DECK
    const info = await tldaFetch(`/api/projects/${name}?include=page-info`)
    const resolved = await reader.resolveDeckForRead(name)
    assert.notEqual(info.sourceRevision, info.pageInfo[0].build.sourceRevision, 'Select a live case whose build lags source')
    assert.equal(resolved.sourceRevision, info.pageInfo[0].build.sourceRevision)
    t.diagnostic(`drift control ${name}: source ${info.sourceRevision}, rendered ${resolved.sourceRevision}`)
  }
})

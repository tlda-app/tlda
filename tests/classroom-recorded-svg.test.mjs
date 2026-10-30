import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractPdfArtifacts } from '../server/lib/build-pdf.mjs'
import { retainedRecordingSvg } from '../server/lib/classroom-recorded-svg.mjs'
import { clipRecordingData } from '../server/lib/recording-publication.mjs'

const pdf = process.env.CLASSROOM_SVG_PDF
const sourceRevision = process.env.CLASSROOM_SVG_SOURCE_REVISION
const savedTake = process.env.CLASSROOM_SVG_RECORDING

test('published SVG identity excludes readable pre-interval bytes, including projected zero-time predecessors', {
  skip: !pdf || !savedTake || !sourceRevision ? 'Requires a real course PDF, its source revision and a retained native SVG take' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'classroom-recorded-svg-'))
  try {
    assert.match(sourceRevision, /^[a-f0-9]{40}$/)
    const original = readFileSync(savedTake)
    const native = JSON.parse(original)
    const page = Object.values(native.baseSnapshot.document.store).find(record => record.type === 'svg-page' && record.props.pageIndex === 0)
    assert.ok(page, 'The retained native take must actually contain an SVG page')
    const documentKey = native.doc
    const target = 'course-pdf'
    const history = join(root, documentKey, 'history')
    const output = join(history, 'shadow-aaaaaaa')
    // Actual PDF extraction, rather than authored SVG or a pretend successful
    // file response. These controlled cache entries are a source-policy check.
    const manifest = await extractPdfArtifacts({ pdfPath: pdf, outDir: output, target,
      project: { sourceFormat: 'pdf', renderer: 'identity', documentFormat: 'paged' } })
    cpSync(output, join(history, 'shadow-bbbbbbb'), { recursive: true })
    const expected = readFileSync(join(output, manifest.pages[0].file))
    assert.ok(expected.length > 1000)

    // Controlled policy input, NOT a new native recording or a playback proof.
    // Keep the native page shape; vary its version sentinel in memory so both
    // identities have a readable real artifact and only the interval differs.
    const sentinelId = 'shape:doc-version--sentinel'
    const sentinel = version => ({ ...native.baseSnapshot.document.store[sentinelId],
      props: { ...native.baseSnapshot.document.store[sentinelId].props, commitHash: version, sourceRevision } })
    const recording = { ...structuredClone(native), duration_ms: 30000,
      baseSnapshot: { document: { store: { [page.id]: page, [sentinelId]: sentinel('aaaaaaa') } } },
      events: [{ t: 10000, kind: 'stroke', put: [sentinel('bbbbbbb')], remove: [] }] }
    const request = (version, interval = null, take = recording) => retainedRecordingSvg({
      filesRoot: root, documentKey, recording: take, shapeId: page.id, version, interval })
    for (const version of ['aaaaaaa', 'bbbbbbb']) {
      const raw = await request(version)
      assert.deepEqual(readFileSync(raw.path), expected, `${version}: real retained bytes must be readable without the interval`)
    }
    const interval = { startMs: 15000, endMs: 20000 }
    assert.deepEqual(readFileSync((await request('bbbbbbb', interval)).path), expected)
    await assert.rejects(request('aaaaaaa', interval), error => error.status === 404
      && error.message === 'This SVG page/version is not present in the readable saved recording.')
    // Positive defect control: the old route's exact projection still exposes
    // those bytes. Thus the exclusion cannot pass because mapping/bytes lack.
    const oldProjection = clipRecordingData(recording, interval)
    assert.deepEqual(readFileSync((await request('aaaaaaa', null, oldProjection)).path), expected)
    // Current output and a source revision are never substitutes for a missing
    // saved-version cache, while writing's identical-page history links work.
    const rawA = await request('aaaaaaa')
    rmSync(rawA.path)
    symlinkSync(join(history, 'shadow-bbbbbbb', manifest.pages[0].file), rawA.path)
    assert.deepEqual(readFileSync((await request('aaaaaaa')).path), expected)
    rmSync(rawA.path)
    mkdirSync(join(root, documentKey, 'output'), { recursive: true })
    cpSync(join(history, 'shadow-bbbbbbb', manifest.pages[0].file), join(root, documentKey, 'output', manifest.pages[0].file))
    await assert.rejects(request('aaaaaaa'), /no retained version-bound page mapping/)
    symlinkSync(join(root, documentKey, 'output', manifest.pages[0].file), rawA.path)
    await assert.rejects(request('aaaaaaa'), /outside its recording project history/)
    rmSync(rawA.path)
    cpSync(join(history, 'shadow-bbbbbbb', manifest.pages[0].file), rawA.path)
    cpSync(rawA.path, join(output, 'other-target-page-1.svg'))
    await assert.rejects(request('aaaaaaa'), /no retained version-bound page mapping/)
    assert.deepEqual(readFileSync(savedTake), original, 'The actual retained take was never mutated')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

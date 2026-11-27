import assert from 'node:assert/strict'
import test from 'node:test'
import { displayedMarkdownSource, documentDownloadTarget } from '../src/shapes/document-download.mjs'
const base = 'https://tlda.example/'

test('explicit Markdown and built Quarto source paths are downloaded without changing their identity', async () => {
  for (const source of ['notes.md', 'chapters/α.qmd']) {
    const result = await documentDownloadTarget({ url: '/docs/p/rendered.html', source }, base)
    assert.equal(new URL(result.href).pathname, `/api/projects/p/source/${encodeURIComponent(source)}`)
    assert.equal(new URL(result.href).searchParams.get('download'), '1')
    assert.equal(result.filename, source.split('/').pop())
  }
})

test('metadata resolves PDF mainFile and materialized Markdown source, not rendered suffixes', async () => {
  const pdf = await documentDownloadTarget({ project: 'paper', outputFile: 'page-1.svg' }, base, async () => Response.json({ format: 'pdf', mainFile: 'figs/error-vs-n.pdf', targets: [{ mainFile: 'figs/error-vs-n.pdf' }] }))
  assert.equal(pdf.filename, 'error-vs-n.pdf')
  const md = await documentDownloadTarget({ url: '/docs/p/hashed.html' }, base, async () => Response.json({ pageInfo: [{ file: 'hashed.html', source: { file: 'source.markdown' } }] }))
  assert.equal(md.filename, 'source.markdown')
  await assert.rejects(documentDownloadTarget({ url: '/docs/p/missing.html' }, base, async () => Response.json({})), /no identified source/)
})

test('uploaded and direct source routes preserve their real filename and discard preview rendering', async () => {
  const uploaded = await documentDownloadTarget({ url: '/api/file?path=%2Fuploads%2Foriginal.pdf&render=markdown' }, base)
  assert.equal(uploaded.filename, 'original.pdf')
  assert.equal(new URL(uploaded.href).searchParams.has('render'), false)
  const direct = await documentDownloadTarget({ url: '/api/projects/p/source/nested%2Freal.md?revision=abcdef0' }, base)
  assert.equal(direct.filename, 'real.md')
  assert.equal(new URL(direct.href).searchParams.get('revision'), 'abcdef0')
  await assert.rejects(documentDownloadTarget({ url: 'https://other.example/api/file?path=a.pdf' }, base), /no local source/)
})

test('historical cards use that build source metadata, never today’s source prop or page metadata', async () => {
  const calls = []
  const result = await documentDownloadTarget({ url: '/docs/p/history/shadow-1234567/quarto/chapter.html', source: 'renamed-today.qmd' }, base, async url => {
    calls.push(url)
    return Response.json(url.includes('/history/') ? [{ file: 'chapter.html', source: { file: 'original.qmd' } }] : { pageInfo: [{ file: 'chapter.html', source: { file: 'renamed-today.qmd' } }] })
  })
  assert.ok(calls.includes('/docs/p/history/shadow-1234567/quarto/page-info.json'))
  assert.equal(result.filename, 'original.qmd')
  assert.equal(new URL(result.href).searchParams.get('revision'), '1234567')
})


test('multi-target PDF without an exact page source fails instead of choosing the project default', async () => {
  await assert.rejects(documentDownloadTarget({ project: 'paper', outputFile: 'page-1.svg' }, base, async () => Response.json({ format: 'pdf', mainFile: 'wrong.pdf', targets: [{ mainFile: 'a.pdf' }, { mainFile: 'b.pdf' }] })), /no identified source/)
})

test('inline card resolves its page metadata instead of the legacy guessed index.md', async () => {
  const result = await documentDownloadTarget({ url: '/docs/p/index.html' }, base, async () => Response.json({ pageInfo: [{ file: 'index.html', source: { file: 'actual-main.md' } }] }))
  assert.equal(result.filename, 'actual-main.md')
})


test('materialized named Markdown cards resolve the existing document column mapping', async () => {
  const result = await documentDownloadTarget({ url: '/docs/p/uploaded.html' }, base, async url => Response.json(url.endsWith('/files') ? { documents: [{ outputFile: 'uploaded.html', sourceFile: 'uploaded.markdown' }] } : {}))
  assert.equal(result.filename, 'uploaded.markdown')
})


test('source metadata failures preserve the server explanation', async () => {
  await assert.rejects(documentDownloadTarget({ url: '/docs/p/index.html' }, base, async () => Response.json({ error: 'Source owner is unavailable' }, { status: 503 })), /Source owner is unavailable/)
})

test('a materialized upload downloads its transient bytes and then the exact accepted filename', async () => {
  const id = '0c7ee4c7-97b0-4650-a504-e57cb16f9bf5'
  const markdownColumn = { temporaryMarkdownColumn: true, materializedDoc: 'p', materializedFile: 'copy.html', materializedSourcePath: '/sender/copy.md' }
  const url = `/docs/p/parts/${id}.html?t=17`
  const sha256 = '1'.repeat(64)
  const transient = await documentDownloadTarget({ url, markdownColumn, displayed: {
    url: new URL(url, base).href, file: `parts/${id}.md`, partId: id, sha256,
  } }, base, async path => {
    assert.equal(path, `/api/projects/p/files?markdownOutput=parts%2F${id}.html`)
    return Response.json({ documents: [{ outputFile: `parts/${id}.html`, sourceFile: `parts/${id}.md`, partId: id }] })
  })
  assert.equal(transient.href, `${base}api/projects/p/parts/${id}/markdown`)
  assert.equal(transient.filename, 'copy.md')
  const live = await documentDownloadTarget({ url: '/docs/p/nested/exact.html', displayed: {
    url: new URL('/docs/p/nested/exact.html', base).href, file: 'nested/exact.markdown', sha256,
  }, markdownColumn: {
    ...markdownColumn, materializedFile: 'nested/exact.html', materializedProjectPath: 'nested/exact.markdown',
  } }, base, async path => {
    assert.equal(path, '/api/projects/p/files?markdownOutput=nested%2Fexact.html')
    return Response.json({ documents: [{ outputFile: 'nested/exact.html', sourceFile: 'nested/exact.markdown' }] })
  })
  assert.equal(live.href, `${base}api/projects/p/source/nested%2Fexact.markdown?download=1`)
  assert.equal(live.filename, 'exact.markdown')
  assert.equal(live.sha256, sha256)
})

test('a Markdown column cannot borrow another owner, page, default PDF or live revision', async () => {
  const markdownColumn = { temporaryMarkdownColumn: true, materializedDoc: 'p', materializedFile: 'notes.html', materializedProjectPath: 'notes.markdown' }
  const lookup = async () => Response.json({ format: 'pdf', mainFile: 'other.pdf' })
  for (const url of ['/docs/other/notes.html', '/docs/p/another.html', '/docs/p/history/shadow-1234567/quarto/notes.html']) {
    await assert.rejects(documentDownloadTarget({ url, markdownColumn }, base, lookup), /no identified source|no source fingerprint/)
  }
})

test('a linked Unicode filename keeps its accepted spelling when the reader records an encoded URL', async () => {
  const url = '/docs/p/%CE%BB.html'
  const target = await documentDownloadTarget({ url, displayed: { url: new URL(url, base).href, file: 'λ.md', sha256: 'a'.repeat(64) },
    markdownColumn: { temporaryMarkdownColumn: true, materializedDoc: 'p', materializedFile: '%CE%BB.html', sharedDocPath: 'λ.md' },
  }, base, async () => Response.json({ documents: [{ sourceFile: 'λ.md', outputFile: 'λ.html' }] }))
  assert.equal(target.filename, 'λ.md')
  assert.equal(new URL(target.href).pathname, '/api/projects/p/source/%CE%BB.md')
})

test('a source Part downloads its source project\'s file at the revision shown, and only from its own page', async () => {
  const id = '47b8732f-3242-4c7b-8db2-8d109b7f118b'
  const markdownColumn = { temporaryMarkdownColumn: true, materializedDoc: 'viewer', materializedFile: `sources/${id}.html`, sourceFileName: 'notes.md' }
  const url = `/docs/viewer/sources/${id}.html?t=17`
  const revision = 'a'.repeat(40)
  const sha256 = '1'.repeat(64)
  const displayed = { url: new URL(url, base).href, file: 'dir/notes.md', partId: id, sha256, project: 'source-project', revision }
  const noLookup = async path => assert.fail(`a source Part needs no metadata lookup; asked ${path}`)
  const target = await documentDownloadTarget({ url, markdownColumn, displayed }, base, noLookup)
  assert.equal(target.href, `${base}api/projects/source-project/source/dir%2Fnotes.md?download=1&revision=${revision}`)
  assert.equal(target.filename, 'notes.md')
  assert.equal(target.sha256, sha256)
  // The fingerprint belongs to the page it came from.
  await assert.rejects(documentDownloadTarget({ url, markdownColumn, displayed: { ...displayed, partId: '0c7ee4c7-97b0-4650-a504-e57cb16f9bf5' } }, base, noLookup), /different addresses/)
  await assert.rejects(documentDownloadTarget({ url: '/docs/viewer/sources/other.html', markdownColumn, displayed }, base, noLookup), /different addresses/)
})

test('a source Part page names its project and revision, and a malformed one is refused', () => {
  const meta = value => ({ URL: 'https://tlda.example/docs/viewer/sources/x.html', head: { querySelector: () => ({ content: encodeURIComponent(JSON.stringify(value)) }) } })
  const fingerprint = { file: 'notes.md', partId: 'x', sha256: '1'.repeat(64) }
  assert.deepEqual(displayedMarkdownSource(meta({ ...fingerprint, project: 'src', revision: 'b'.repeat(40) })),
    { url: 'https://tlda.example/docs/viewer/sources/x.html', ...fingerprint, project: 'src', revision: 'b'.repeat(40) })
  assert.equal(displayedMarkdownSource(meta(fingerprint)).project, undefined)
  assert.throws(() => displayedMarkdownSource(meta({ ...fingerprint, project: 'src', revision: 'HEAD' })), /source project and revision/)
})

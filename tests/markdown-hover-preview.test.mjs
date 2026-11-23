import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readMarkdownHover, renderMarkdownHover } from '../server/lib/markdown-hover-preview.mjs'
import { loadMarkdownChipPreview } from '../src/shapes/markdown-chip-hover.mjs'

test('preview uses document Markdown renderer with headings, emphasis and math', () => {
  const html = renderMarkdownHover('# Heading\n\n**Bold** and $x^2$.', 'notes.md')
  assert.match(html, /<h1[^>]*>Heading/)
  assert.match(html, /<strong>Bold<\/strong>/)
  assert.match(html, /katex/)
  assert.throws(() => renderMarkdownHover('text', 'script.js'), /Markdown file/)
})

// Skip, 2026-11-23: a Markdown doc opens in the annotation viewer at any size.
// A 48 KB doc with math rendered to 1.38 MB, past the old client cap.
test('an uploaded Markdown file over 128 KiB renders whole, with no size refusal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'markdown-hover-'))
  try {
    const file = join(dir, 'large.md')
    const paragraph = 'Words and $x_i^2 + \\sum_j y_j$ math.\n\n'
    const source = `# Large\n\n${paragraph.repeat(Math.ceil(200 * 1024 / paragraph.length))}## End marker\n`
    await writeFile(file, source)
    assert.ok(Buffer.byteLength(source) > 128 * 1024)
    const html = await readMarkdownHover(file)
    assert.match(html, /<h1[^>]*>Large/)
    assert.match(html, /End marker/)
    assert.ok(html.length > 1024 * 1024, `rendered ${html.length} bytes`)
  } finally { await rm(dir, { recursive: true }) }
})

test('hover fetch uses only existing same-origin file routes and forwards cancellation', async () => {
  const controller = new AbortController()
  const calls = []
  const fetcher = async (url, options) => { calls.push({ url, options }); return Response.json({ html: '<h1>Rendered</h1>' }) }
  const base = 'https://tlda.example/?project=notes'
  assert.match(await loadMarkdownChipPreview({ path: '/remote/a.md', url: '/api/file?path=%2Fuploads%2Fa.md', base, signal: controller.signal }, fetcher), /Rendered/)
  assert.equal(new URL(calls[0].url).searchParams.get('render'), 'markdown')
  assert.equal(calls[0].options.signal, controller.signal)
  await loadMarkdownChipPreview({ path: '/remote/a.md', url: 'https://foreign.example/api/file?path=a.md', eventId: 12, base, signal: controller.signal }, fetcher)
  assert.equal(new URL(calls[1].url).pathname, '/api/file-preview')
  assert.equal(new URL(calls[1].url).searchParams.get('event'), '12')
  controller.abort()
  await assert.rejects(loadMarkdownChipPreview({ path: '/a.md', eventId: 12, base, signal: controller.signal }, fetcher), { name: 'AbortError' })
})

test('a rendered response over 1 MiB is returned whole, and late aborted data is rejected', async () => {
  const controller = new AbortController()
  const input = { path: '/a.md', eventId: 1, base: 'https://tlda.example', signal: controller.signal }
  const big = `<h1>Big</h1>${'<p>x</p>'.repeat(300000)}<p>last</p>`
  const html = await loadMarkdownChipPreview(input, async () => Response.json({ html: big }))
  assert.equal(html, big)
  await assert.rejects(loadMarkdownChipPreview(input, async () => { controller.abort(); return Response.json({ html: 'late' }) }), { name: 'AbortError' })
})

test('a failed preview says what the server reported', async () => {
  const input = { path: '/a.md', eventId: 1, base: 'https://tlda.example', signal: new AbortController().signal }
  await assert.rejects(loadMarkdownChipPreview(input, async () => Response.json({ error: 'a.md as sent by fleet:x in #1: ENOENT' }, { status: 502 })),
    /could not be previewed \(502: a\.md as sent by fleet:x in #1: ENOENT\)/)
})

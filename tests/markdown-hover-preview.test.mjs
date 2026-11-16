import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readMarkdownHover, renderMarkdownHover, MARKDOWN_HOVER_MAX_BYTES } from '../server/lib/markdown-hover-preview.mjs'
import { loadMarkdownChipPreview } from '../src/shapes/markdown-chip-hover.mjs'

test('preview uses document Markdown renderer with headings, emphasis and math', () => {
  const html = renderMarkdownHover('# Heading\n\n**Bold** and $x^2$.', 'notes.md')
  assert.match(html, /<h1[^>]*>Heading/)
  assert.match(html, /<strong>Bold<\/strong>/)
  assert.match(html, /katex/)
  assert.throws(() => renderMarkdownHover('text', 'script.js'), /Markdown file/)
})

test('uploaded source read is bounded before rendering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'markdown-hover-'))
  try {
    const file = join(dir, 'large.md')
    await writeFile(file, 'x'.repeat(MARKDOWN_HOVER_MAX_BYTES + 1))
    await assert.rejects(readMarkdownHover(file), error => error.status === 413)
    await writeFile(file, '# Small')
    assert.match(await readMarkdownHover(file), /<h1[^>]*>Small/)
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

test('rendered response is bounded while streaming, and late aborted data is rejected', async () => {
  let cancelled = false
  const controller = new AbortController()
  const input = { path: '/a.md', eventId: 1, base: 'https://tlda.example', signal: controller.signal }
  const large = () => new Response(new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(600000)) }, cancel() { cancelled = true },
  }))
  await assert.rejects(loadMarkdownChipPreview(input, large), /too large/)
  assert.equal(cancelled, true)
  await assert.rejects(loadMarkdownChipPreview(input, async () => { controller.abort(); return new Response('late') }), { name: 'AbortError' })
})

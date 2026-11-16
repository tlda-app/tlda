import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { documentSourceFile } from '../src/shapes/document-download.mjs'

const base = 'https://tlda.example/'

// /docs/notes/guide.html is a markdown page rendered on demand: no
// page-info entry names it, and the project's documents listing does.
function markdownProject(url) {
  if (url.startsWith('/api/projects/notes?')) return Response.json({ format: 'markdown', mainFile: 'index.md', targets: [{}, {}], pageInfo: [] })
  if (url === '/docs/notes/page-info.json') return Response.json([])
  if (url === '/api/projects/notes/files') return Response.json({ documents: [{ outputFile: 'guide.html', sourceFile: 'guide.md' }] })
  throw new Error(`unexpected ${url}`)
}

test('a page linked without @file resolves to the source file it was built from', async () => {
  const resolved = await documentSourceFile({ url: '/docs/notes/guide.html' }, base, async url => markdownProject(url))
  assert.deepEqual(resolved, { owner: 'notes', file: 'guide.md', version: null })
})

test('a past build names no current source file', async () => {
  const resolved = await documentSourceFile({ url: '/docs/p/history/shadow-1234567/quarto/chapter.html' }, base,
    async () => Response.json([{ file: 'other.html', source: { file: 'other.qmd' } }]))
  assert.equal(resolved.version, '1234567')
  assert.equal(resolved.file, '')
})

test('a card parks its page with the source file it resolves, so the line is found', () => {
  const source = readFileSync(new URL('../src/shapes/InlineDocShape.tsx', import.meta.url), 'utf8')
  const hook = source.slice(source.indexOf('function useParkedPage'), source.indexOf('function usePlaceOnAnchor'))
  assert.match(hook, /documentSourceFile\(\{ url \}/, 'the page asks its project for its source file')
  assert.match(hook, /spatialWorldDocument === true && !page\.props\?\.source/, 'only an unsourced parked page is filled in')
  assert.match(hook, /updateShape\(\{ id, type: 'html-page', props: \{ source \} \}/)
})

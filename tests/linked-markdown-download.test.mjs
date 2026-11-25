import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { documentDownloadTarget } from '../src/shapes/document-download.mjs'

test('Download resolves a linked Markdown column only to its unique served project source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tlda-linked-download-'))
  const projects = join(root, 'projects')
  process.env.TLDA_CONFIG_DIR = join(root, 'config')
  await mkdir(process.env.TLDA_CONFIG_DIR)
  await writeFile(join(process.env.TLDA_CONFIG_DIR, 'server.yaml'), `uploadDir: ${JSON.stringify(join(root, 'uploads'))}\n`)
  const { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } = await import('../server/lib/project-store.mjs')
  await initProjectStore(projects)
  let server
  try {
    createProject({ name: 'notes', format: 'markdown', mainFile: 'index.md' })
    const files = [
      { path: 'index.md', content: '[Note](included.markdown)\n\n[Other](same.markdown)\n' },
      { path: 'included.markdown', content: '# Note\r\n\r\nπ.  \r\n' },
      { path: 'same.md', content: 'Short extension' },
      { path: 'same.markdown', content: 'Long extension' },
    ]
    const git = await (await sourceLifecycleStore('notes')).gitRepository()
    const revision = await git.acceptRevision({ project: 'notes', parent: null, files, message: 'Initial Markdown' })
    await git.advanceHead('notes', revision, null)
    for (const file of files) await writeFile(join(projects, 'notes', 'source', file.path), file.content)

    const app = express()
    app.use('/api/projects', (await import('../server/routes/projects.mjs')).default)
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    const base = `http://127.0.0.1:${server.address().port}`
    const requests = []
    const read = path => {
      requests.push(path)
      return fetch(new URL(path, base))
    }
    const resolveColumn = file => documentDownloadTarget({
      url: `/docs/notes/${file}`,
      markdownColumn: { temporaryMarkdownColumn: true, materializedDoc: 'notes', materializedFile: file },
    }, base, read)

    const listing = await (await read('/api/projects/notes/files')).json()
    assert.ok(!listing.documents.some(doc => doc.sourceFile === 'included.markdown'))
    const target = await resolveColumn('included.html')
    assert.equal(target.filename, 'included.markdown')
    assert.deepEqual(Buffer.from(await (await fetch(target.href)).arrayBuffer()), Buffer.from(files[1].content))
    for (const output of ['same.html', 'absent.html']) {
      await assert.rejects(resolveColumn(output), /no identified source/)
    }
    requests.length = 0
    await assert.rejects(resolveColumn(`history/shadow-${revision}/quarto/included.html`), /no identified source/)
    assert.ok(requests.every(path => !path.includes('/files')), 'a historical page never asks for a live mapping')
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    await rm(root, { recursive: true, force: true })
  }
})

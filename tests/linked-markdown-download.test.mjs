import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
    createProject({ name: 'notes', documentRoots: [{ path: 'index.md', format: 'markdown' }] })
    const files = [
      { path: 'index.md', content: '[Note](included.markdown)\n\n[Other](same.markdown)\n' },
      { path: 'included.markdown', content: '\uFEFF# Note\r\n\r\nπ.  \r\nfin' },
      { path: 'same.md', content: 'Short extension' },
      { path: 'same.markdown', content: 'Long extension' },
    ]
    const git = await (await sourceLifecycleStore('notes')).gitRepository()
    const revision = await git.acceptRevision({ project: 'notes', parent: null, files, message: 'Initial Markdown' })
    await git.advanceHead('notes', revision, null)
    for (const file of files) await writeFile(join(projects, 'notes', 'source', file.path), file.content)

    process.env.TLDA_TOKEN_READ = 'synthetic-download-reader'
    const { initAuth } = await import('../server/lib/auth.mjs')
    initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
    const app = express()
    app.use('/api/projects', (await import('../server/routes/projects.mjs')).default)
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    const base = `http://127.0.0.1:${server.address().port}`
    const requests = []
    const read = path => {
      requests.push(path)
      return fetch(new URL(path, base), { headers: { Authorization: 'Bearer synthetic-download-reader' } })
    }
    const sha256 = createHash('sha256').update(files[1].content).digest('hex')
    const resolveColumn = (file, sourceFile, recorded) => documentDownloadTarget({
      url: `/docs/notes/${file}`,
      displayed: sourceFile && { url: base + '/docs/notes/' + file, file: sourceFile, sha256 },
      markdownColumn: { temporaryMarkdownColumn: true, materializedDoc: 'notes', materializedFile: file, materializedProjectPath: recorded },
    }, base, read)

    const listing = await (await read('/api/projects/notes/files')).json()
    assert.ok(!listing.documents.some(doc => doc.sourceFile === 'included.markdown'))
    const target = await resolveColumn('included.html', 'included.markdown', 'included.markdown')
    assert.equal(target.filename, 'included.markdown')
    assert.equal(target.sha256, sha256)
    assert.equal((await fetch(target.href)).status, 401)
    assert.equal((await fetch(base + '/api/projects/notes/files?markdownOutput=included.html')).status, 401)
    assert.deepEqual(Buffer.from(await (await read(target.href)).arrayBuffer()), Buffer.from(files[1].content))
    for (const output of ['same.html', 'absent.html']) {
      await assert.rejects(resolveColumn(output, output.replace('.html', '.md')), /no unique current source/)
    }
    await assert.rejects(resolveColumn('same.html', 'same.md', 'same.markdown'), /no longer matches/)
    requests.length = 0
    await assert.rejects(resolveColumn(`history/shadow-${revision}/quarto/included.html`), /no identified source/)
    assert.ok(requests.every(path => !path.includes('/files')), 'a historical page never asks for a live mapping')
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    await rm(root, { recursive: true, force: true })
  }
})

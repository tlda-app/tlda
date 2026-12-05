// Another project's document embedded in this one is a source Part: one
// record in this project's parts manifest naming {project, path} in the other
// project's accepted source. No copy, no document root, one Part per source,
// and the reverse index knows which windows a source path feeds.
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'tlda-source-parts-'))
const configDir = join(root, 'config')
const projectsDir = join(root, 'projects')
mkdirSync(configDir, { recursive: true })
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), `uploadDir: ${JSON.stringify(join(root, 'uploads'))}\n`)

const express = (await import('express')).default
const { initProjectStore, closeProjectStore, createProject, readProject, readProjectPartsManifest, sourceLifecycleStore, projectDir } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const { default: projectsRouter } = await import('../server/routes/projects.mjs')
const { listLazyMarkdownColumns } = await import('../server/lib/document-columns.mjs')
const { createSourcePartsIndex, sourcePartsIndex } = await import('../server/lib/source-parts-index.mjs')

async function seed(name, files) {
  createProject({ name, title: name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const parent = await git.head(name)
  const revision = await git.acceptRevision({ project: name, parent, files: Object.entries(files).map(([path, content]) => ({ path, content })), message: 'seed' })
  await git.advanceHead(name, revision, parent)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(projectsDir, name, 'source', ...path.split('/').slice(0, -1)), { recursive: true })
    writeFileSync(join(projectsDir, name, 'source', path), content)
  }
  return revision
}

const sourceHead = await seed('paper-src', { 'main.md': '# Source paper\n', 'notes/claims.md': '# Claims\n\nOne.\n', 'Proof.lean': 'theorem t : True := trivial\n' })
await seed('reader-dest', { 'main.md': '# Reader\n' })

const app = express()
app.use(express.json())
const submissions = []
app.locals.sourceRoomDaemon = { submitFiles: async (...args) => { submissions.push(args); throw new Error('a source Part must not submit') } }
app.use('/api/projects', projectsRouter)
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
const base = `http://127.0.0.1:${server.address().port}/api/projects`
const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
const embed = (sourcePath, sourceProject = 'paper-src') => call('POST', '/reader-dest/parts', { sourceProject, sourcePath })

test('an embed of another project\'s document is one source Part: no copy, no root, no submission', async () => {
  const before = (await readProject('reader-dest')).documentRoots
  const res = await embed('notes/claims.md')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.kind, 'source-part')
  assert.equal(res.body.readOnly, true)
  assert.equal(res.body.revision, sourceHead)
  assert.equal(res.body.outputFile, `sources/${res.body.partId}.html`)
  assert.equal(submissions.length, 0)
  assert.deepEqual((await readProject('reader-dest')).documentRoots, before, 'no destination document root')
  assert.equal(existsSync(join(projectsDir, 'reader-dest', 'source', 'paper-src')), false, 'no copy in destination source')
  const [part] = (await readProjectPartsManifest('reader-dest')).parts.filter(p => p.id === res.body.partId)
  assert.deepEqual(part.storage, { type: 'source', project: 'paper-src', path: 'notes/claims.md' })
  assert.equal(part.path, undefined, 'a source Part names no file under this project')
  const [column] = await listLazyMarkdownColumns('reader-dest', { outputFile: res.body.outputFile })
  assert.deepEqual(column.storage, part.storage)
  assert.equal(column.format, 'markdown')
  assert.equal(column.sourceFile, null)
})

test('a repeat embed, and two simultaneous ones, return the same Part', async () => {
  const [a, b] = await Promise.all([embed('Proof.lean'), embed('Proof.lean')])
  assert.equal(a.status, 200, JSON.stringify(a.body))
  assert.equal(a.body.partId, b.body.partId)
  assert.equal([a.body.created, b.body.created].filter(Boolean).length, 1)
  const again = await embed('Proof.lean')
  assert.equal(again.body.partId, a.body.partId)
  assert.equal(again.body.created, false)
  const parts = (await readProjectPartsManifest('reader-dest')).parts.filter(p => p.storage?.path === 'Proof.lean')
  assert.equal(parts.length, 1)
  const [column] = await listLazyMarkdownColumns('reader-dest', { outputFile: a.body.outputFile })
  assert.equal(column.format, 'lean')
})

test('only a proven project source becomes a Part', async () => {
  assert.equal((await embed('notes/missing.md')).status, 404)
  assert.equal((await embed('notes/claims.md', 'no-such-project')).status, 404)
  assert.equal((await embed('../etc/passwd.md')).status, 400)
  assert.equal((await embed('data.csv')).status, 400)
  assert.equal((await call('POST', '/reader-dest/parts/transient', { sourceProject: 'paper-src', sourcePath: 'notes/claims.md' })).status, 400,
    'no transient copy of another project\'s document')
})

test('the reverse index follows Part create and delete, and deleting a Part removes no file here', async () => {
  const res = await embed('main.md')
  assert.ok(sourcePartsIndex.pathsOf('paper-src').includes('main.md'))
  // A destination file at the same relative path as the source is not the Part's.
  writeFileSync(join(projectDir('reader-dest'), 'main.md'), 'not the part\n')
  const deleted = await call('DELETE', `/reader-dest/parts/${res.body.partId}`)
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(readFileSync(join(projectDir('reader-dest'), 'main.md'), 'utf8'), 'not the part\n')
  assert.ok(!sourcePartsIndex.pathsOf('paper-src').includes('main.md'))
})

test('an existing copied document stays as it was', async () => {
  // A copy filed by the earlier copy leg: an ordinary file and root of the destination.
  await seed('copy-dest', { 'main.md': '# Copy dest\n', 'paper-src/notes/claims.md': '# Claims (copied)\n' })
  const { addProjectDocumentRoot } = await import('../server/lib/project-store.mjs')
  await addProjectDocumentRoot('copy-dest', 'paper-src/notes/claims.md')
  const res = await call('POST', '/copy-dest/parts', { sourceProject: 'paper-src', sourcePath: 'notes/claims.md' })
  assert.equal(res.body.kind, 'source-part')
  const { markdownDocumentColumnForOutputFile } = await import('../server/lib/document-columns.mjs')
  const copy = await markdownDocumentColumnForOutputFile('copy-dest', 'paper-src/notes/claims.html')
  assert.equal(copy?.sourceFile, 'paper-src/notes/claims.md', 'the copy is still served as its own document')
  assert.equal(readFileSync(join(projectsDir, 'copy-dest', 'source', 'paper-src/notes/claims.md'), 'utf8'), '# Claims (copied)\n')
  assert.ok((await readProject('copy-dest')).documentRoots.some(r => r.path === 'paper-src/notes/claims.md'))
})

test('a head change names exactly the windows whose path changed', () => {
  const index = createSourcePartsIndex()
  index.load('dest-a', [{ id: 'p1', storage: { type: 'source', project: 'src', path: 'a.md' } }, { id: 'local', storage: { type: 'project', path: 'n.md' } }])
  index.add('dest-b', { id: 'p2', storage: { type: 'source', project: 'src', path: 'a.md' } })
  index.add('dest-b', { id: 'p3', storage: { type: 'source', project: 'src', path: 'b.md' } })
  const first = index.changed('src', new Map([['a.md', 'x'], ['b.md', 'y']]))
  assert.deepEqual(first.map(w => w.outputFile).sort(), ['sources/p1.html', 'sources/p2.html', 'sources/p3.html'])
  assert.deepEqual(index.changed('src', new Map([['a.md', 'x'], ['b.md', 'y']])), [])
  assert.deepEqual(index.changed('src', new Map([['a.md', 'x2'], ['b.md', 'y']])).map(w => w.destination).sort(), ['dest-a', 'dest-b'])
  assert.deepEqual(index.changed('src', new Map([['a.md', 'x2']])).map(w => w.partId), ['p3'], 'a path gone at head is a change')
  index.load('dest-a', [])
  assert.deepEqual(index.changed('src', new Map([['a.md', 'x3']])).map(w => w.partId), ['p2'])
  index.remove('dest-b', 'p2')
  assert.deepEqual(index.pathsOf('src'), ['b.md'])
})

test('a source Part page fingerprints the bytes it shows and names their project and revision', async () => {
  const { renderMarkdownColumnHtml } = await import('../server/lib/build-markdown.mjs')
  const { createHash } = await import('node:crypto')
  const bytes = Buffer.from('# Notes\n\nLine one.\n')
  const html = renderMarkdownColumnHtml({ sourceBytes: bytes, title: 'notes.md', projectName: 'src', sourceFile: 'dir/notes.md', mainFile: null,
    partId: 'p1', sourceProject: 'src', sourceRevision: 'c'.repeat(40) })
  const tag = html.match(/<meta name="tlda-markdown-source" content="([^"]+)">/)
  assert.ok(tag, 'the page carries the fingerprint Download verifies')
  assert.deepEqual(JSON.parse(decodeURIComponent(tag[1])), {
    file: 'dir/notes.md', partId: 'p1', sha256: createHash('sha256').update(bytes).digest('hex'), project: 'src', revision: 'c'.repeat(40),
  })
  const own = renderMarkdownColumnHtml({ sourceBytes: bytes, title: 'n', sourceFile: 'n.md', partId: 'p2' })
  assert.ok(!decodeURIComponent(own.match(/content="([^"]+)">/)[1]).includes('"project"'), 'a page of this project names no other project')
})

test.after(async () => {
  server.closeAllConnections(); server.close()
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

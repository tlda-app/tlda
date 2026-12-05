// A Lean upload with no live source gets one: a click files it once as a real
// project source document, declared with format `lean`, served lazily by the
// same column list the `/docs` route reads, and rendered as coloured Lean.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'tlda-lean-live-'))
const configDir = join(root, 'config')
const uploadsDir = join(root, 'uploads')
const projectsDir = join(root, 'projects')
mkdirSync(configDir, { recursive: true })
mkdirSync(uploadsDir, { recursive: true })
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), `uploadDir: ${JSON.stringify(uploadsDir)}\n`)

const express = (await import('express')).default
const { initProjectStore, closeProjectStore, createProject, readProject, sourceLifecycleStore, projectDocumentRoots, projectPartsRoot } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const { default: projectsRouter } = await import('../server/routes/projects.mjs')
const { listLazyMarkdownColumns } = await import('../server/lib/document-columns.mjs')
const { documentRootsIn } = await import('../shared/document-roots.mjs')
const { renderLeanDocumentHtml } = await import('../server/lib/lean-source-page.mjs')

const PROJECT = 'lean-live-probe'
createProject({ name: PROJECT, title: 'lean live probe', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
mkdirSync(join(projectsDir, PROJECT, 'source'), { recursive: true })
writeFileSync(join(projectsDir, PROJECT, 'source', 'main.md'), '# Main\n')

const LEAN = '-- a note & <tag>\ntheorem two : 1 + 1 = 2 := by\n  rfl\n'

function writeUpload(name, bytes) {
  const abs = join(uploadsDir, name)
  writeFileSync(abs, bytes)
  return { abs, url: `/api/file?path=${encodeURIComponent(abs)}` }
}

function stubApp() {
  const calls = []
  const app = express()
  app.use(express.json())
  app.locals.adoptClickedSourceDocument = async () => null
  app.locals.sourceRoomDaemon = {
    submitFiles: async (name, body) => {
      calls.push(['submitFiles', name, body])
      const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: body.files.map(f => f.path) } })
      const git = await lifecycle.gitRepository()
      const parent = await git.head(name)
      const previous = parent ? await git.readManifest(parent) : []
      const replaced = new Set(body.files.map(file => file.path))
      // As the real acceptance does (3de6746, 79b2439): the accepted revision
      // is the closure of the roots computed from the submitted tree
      // (documentRootsIn, by file type) PLUS each existing root the project
      // declares with a format its type does not imply (a filed Lean file).
      // A file outside both is not accepted although it lands on disk.
      const all = [...previous.filter(file => !replaced.has(file.path)).map(file => ({ path: file.path, sha: file.sha256 })), ...body.files]
      const contents = new Map(body.files.map(file => [file.path, file.content]))
      const roots = new Set((await documentRootsIn(all.map(file => file.path), async file => contents.get(file) ?? null)).map(root => root.path))
      for (const root of (await readProject(name))?.documentRoots || []) {
        if (root?.format === 'lean' && all.some(file => file.path === root.path)) roots.add(root.path)
      }
      const revision = await git.acceptRevision({
        project: name, parent, message: 'test lean filing',
        files: all.filter(file => roots.has(file.path)),
      })
      await git.advanceHead(name, revision, parent)
      for (const file of body.files) {
        const target = join(projectsDir, name, 'source', file.path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, file.content)
      }
      lifecycle.recordRevisionAdmission(name, revision, null)
      lifecycle.recordRevisionPhase(name, revision, 'build', 'built', { ok: true })
      return { status: 200, body: { ok: true, revision } }
    },
  }
  app.use('/api/projects', projectsRouter)
  return { app, calls }
}

async function request(app, method, path, body) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${PROJECT}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  } finally {
    server.closeAllConnections(); server.close()
  }
}

// Needs 3de6746 + 79b2439 (claude-o3vc5xvt): the Lean root must be declared
// before the filing is submitted, and acceptance must keep declared Lean
// roots. Without them the filed file is not in the accepted revision.
test('a Lean upload click files it once as a declared lean document served at its own page', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('1795000000001-two.lean', LEAN)
  const res = await request(app, 'POST', '/parts', { sourcePath: 'two.lean', title: 'two.lean', sourceUrl: upload.url })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.live, true)
  assert.equal(res.body.projectPath, '1795000000001-two.lean')
  assert.equal(res.body.outputFile, '1795000000001-two.lean.html')
  const submitted = calls.filter(([op]) => op === 'submitFiles')
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0][2].files[0].content, LEAN)
  const accepted = await (await sourceLifecycleStore(PROJECT)).gitRepository()
  assert.ok((await accepted.readManifest(await accepted.head(PROJECT))).some(entry => entry.path === '1795000000001-two.lean'),
    'the filed Lean file is in the accepted revision')
  const project = await readProject(PROJECT)
  assert.deepEqual(project.documentRoots.find(r => r.path === '1795000000001-two.lean'), { path: '1795000000001-two.lean', format: 'lean' })
  const [column] = await listLazyMarkdownColumns(PROJECT, { outputFile: '1795000000001-two.lean.html' })
  assert.equal(column.format, 'lean')
  assert.equal(column.sourceFile, '1795000000001-two.lean')

  // Parts lists it at its served address.
  const parts = await request(app, 'GET', '/parts')
  assert.ok(parts.body.some(page => page.file === '1795000000001-two.lean.html' && page.format === 'lean'), JSON.stringify(parts.body))

  // An edit through the source room is what the page now serves; a re-click
  // reopens the same document without submitting the upload over it.
  const git = await (await sourceLifecycleStore(PROJECT)).gitRepository()
  await app.locals.sourceRoomDaemon.submitFiles(PROJECT, {
    files: [{ path: '1795000000001-two.lean', content: 'theorem edited : True := trivial\n', encoding: 'utf8' }],
    expectedRevision: await git.head(PROJECT),
  })
  const before = calls.length
  const again = await request(app, 'POST', '/parts', { sourcePath: 'two.lean', sourceUrl: upload.url })
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.branchAdd.added, false)
  assert.equal(calls.length, before)
  const edited = await git.readRevisionFiles(await git.head(PROJECT), ['1795000000001-two.lean'])
  assert.equal(edited.get('1795000000001-two.lean').toString(), 'theorem edited : True := trivial\n')
})

test('a Lean file in source that nobody declared is not a document', async () => {
  writeFileSync(join(projectsDir, PROJECT, 'source', 'Companion.lean'), LEAN)
  const roots = await projectDocumentRoots(PROJECT)
  assert.ok(!roots.some(r => r.path === 'Companion.lean'), JSON.stringify(roots))
  assert.deepEqual(await listLazyMarkdownColumns(PROJECT, { outputFile: 'Companion.lean.html' }), [])
})

test('a shared Lean upload gets a transient Lean part served as a Lean column', async () => {
  const { app } = stubApp()
  const upload = writeUpload('1795000000002-shared.lean', LEAN)
  const res = await request(app, 'POST', '/parts/transient', { sourceUrl: upload.url })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.match(res.body.outputFile, /^parts\/[0-9a-f-]+\.lean\.html$/)
  const [column] = await listLazyMarkdownColumns(PROJECT, { outputFile: res.body.outputFile })
  assert.equal(column.format, 'lean')
  assert.equal(column.sourceRoot, projectPartsRoot(PROJECT))
})

test('the Lean page is the official grammar\'s colours, escaped, one anchored span per line', () => {
  const html = renderLeanDocumentHtml({ source: LEAN, title: 'two.lean' })
  assert.match(html, /<title>two\.lean<\/title>/)
  assert.match(html, /<span class="line" id="L1" data-source-line="1"><span style="color:#8A8F98;font-style:italic">-- a note &amp; &lt;tag&gt;<\/span><\/span>/)
  assert.match(html, /<span class="line" id="L2" data-source-line="2"><span style="color:#C0607A">theorem<\/span>/)
  assert.match(html, /id="L3"/)
  assert.doesNotMatch(html, /id="L4"/)
})

test.after(async () => {
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

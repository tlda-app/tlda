import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// Every shared document opens the same way: the click path commits it into the
// open project exactly as before, while a transient part (the July project-part
// path, outside source/) shows it at once and is deleted after the swap.

const root = mkdtempSync(join(tmpdir(), 'tlda-shared-transient-'))
const configDir = join(root, 'config')
const uploadsDir = join(root, 'uploads')
const projectsDir = join(root, 'projects')
mkdirSync(configDir, { recursive: true })
mkdirSync(uploadsDir, { recursive: true })
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), `uploadDir: ${JSON.stringify(uploadsDir)}\n`)

const express = (await import('express')).default
const { initProjectStore, closeProjectStore, createProject, readProject, sourceLifecycleStore, readProjectPartsManifest, writeProjectPartsManifest, projectPartsRoot } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const { default: projectsRouter } = await import('../server/routes/projects.mjs')
const { listProjectPartColumns } = await import('../server/lib/document-columns.mjs')

const PAPER = 'paper-copy'
const PAPER_ROOTS = [{ path: 'main.tex', format: 'svg' }]
createProject({ name: PAPER, mainFile: 'main.tex', format: 'svg', documentRoots: PAPER_ROOTS })
writeFileSync(join(projectsDir, PAPER, 'source', 'main.tex'), '\\documentclass{article}\\begin{document}Paper\\end{document}\n')

// The daemon's submission, as clicked-upload-branch.test.mjs stubs it: accept,
// publish, and land the files in the live source tree.
function app() {
  const submissions = []
  const instance = express()
  instance.use(express.json())
  instance.locals.adoptClickedSourceDocument = async () => null
  instance.locals.sourceRoomDaemon = {
    submitFiles: async (name, body) => {
      submissions.push({ name, files: body.files.map(({ path, content }) => ({ path, content })), expectedRevision: body.expectedRevision })
      const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: body.files.map(f => f.path) } })
      const git = await lifecycle.gitRepository()
      const parent = await git.head(name)
      const previous = parent ? await git.readManifest(parent) : []
      const replaced = new Set(body.files.map(file => file.path))
      const revision = await git.acceptRevision({
        project: name, parent, message: 'test filing',
        files: [...previous.filter(f => !replaced.has(f.path)).map(f => ({ path: f.path, sha: f.sha256 })), ...body.files],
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
  instance.use('/api/projects', projectsRouter)
  return { app: instance, submissions }
}

async function call(instance, method, path, body) {
  const server = await new Promise(resolve => { const s = instance.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('a share writes only a transient part: outside source, no commit, unlisted, served at its address, deleted on request', async () => {
  const { app: instance, submissions } = app()
  const { listLazyMarkdownColumns } = await import('../server/lib/document-columns.mjs')
  const abs = join(uploadsDir, '1795439000000-shared-notes.md')
  writeFileSync(abs, '# Shared notes\n\nv1\n')
  const sourceUrl = `/api/file?path=${encodeURIComponent(abs)}`
  const git = await (await sourceLifecycleStore(PAPER)).gitRepository()
  const headBefore = await git.head(PAPER)
  const written = await call(instance, 'POST', `/${PAPER}/parts/transient`, { sourceUrl })
  assert.equal(written.status, 200, JSON.stringify(written.body))
  assert.match(written.body.outputFile, /^parts\/[0-9a-f-]{36}\.html$/)
  const file = join(projectPartsRoot(PAPER), 'parts', `${written.body.partId}.md`)
  assert.equal(readFileSync(file, 'utf8'), '# Shared notes\n\nv1\n')
  assert.ok(!file.startsWith(join(projectsDir, PAPER, 'source')), 'the part lives outside source/')
  assert.deepEqual(submissions, [], 'nothing is submitted')
  assert.equal(await git.head(PAPER), headBefore, 'no revision, so no build')
  assert.deepEqual((await readProject(PAPER)).documentRoots, PAPER_ROOTS)
  assert.equal((await listProjectPartColumns(PAPER)).length, 0, 'a transient part is not one of the project\'s documents')
  const project = await readProject(PAPER)
  assert.equal((await listLazyMarkdownColumns(PAPER, { project, outputFile: written.body.outputFile }))[0]?.file, written.body.outputFile, 'the docs route serves it at its address')
  const again = await call(instance, 'POST', `/${PAPER}/parts/transient`, { sourceUrl })
  assert.equal(again.body.partId, written.body.partId, 'a repeated share or the click finds the same part')
  // Never clicked: it stays as written, uncommitted.
  assert.equal(await git.head(PAPER), headBefore)
  const deleted = await call(instance, 'DELETE', `/${PAPER}/parts/${written.body.partId}`)
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(existsSync(file), false)
  assert.equal((await readProjectPartsManifest(PAPER)).parts.some(part => part.id === written.body.partId), false)
})

test('an uploaded chip still commits exactly as before: same path, bytes, head and root', async () => {
  const { app: instance, submissions } = app()
  const abs = join(uploadsDir, '1795439050727-go-timing-check.md')
  writeFileSync(abs, '# Go timing\n')
  const git = await (await sourceLifecycleStore(PAPER)).gitRepository()
  const head = await git.head(PAPER)
  const res = await call(instance, 'POST', `/${PAPER}/parts`, { sourcePath: 'go-timing-check.md', sourceUrl: `/api/file?path=${encodeURIComponent(abs)}` })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(submissions, [{ name: PAPER, files: [{ path: '1795439050727-go-timing-check.md', content: '# Go timing\n' }], expectedRevision: head }])
  assert.equal(res.body.outputFile, '1795439050727-go-timing-check.html')
  assert.deepEqual((await readProject(PAPER)).documentRoots.map(r => r.path), ['main.tex', '1795439050727-go-timing-check.md'])
})

test('another project\'s Markdown document is committed through the same click path, as a copy at its head', async () => {
  const NOTES = 'lecture-notes'
  createProject({ name: NOTES, mainFile: 'index.md', format: 'markdown' })
  const { app: instance, submissions } = app()
  await instance.locals.sourceRoomDaemon.submitFiles(NOTES, { files: [{ path: 'notes/week-1.md', content: '# Week 1\n', encoding: 'utf8' }], expectedRevision: null })
  submissions.length = 0
  const res = await call(instance, 'POST', `/${PAPER}/parts`, { sourceProject: NOTES, sourcePath: 'notes/week-1.md' })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].name, PAPER)
  assert.deepEqual(submissions[0].files, [{ path: `${NOTES}/notes/week-1.md`, content: '# Week 1\n' }])
  assert.equal(res.body.outputFile, `${NOTES}/notes/week-1.html`)
  assert.ok((await readProject(PAPER)).documentRoots.some(r => r.path === `${NOTES}/notes/week-1.md`))
  // Its transient part comes from the same head bytes, with nothing committed.
  const transient = await call(instance, 'POST', `/${PAPER}/parts/transient`, { sourceProject: NOTES, sourcePath: 'notes/week-1.md' })
  assert.equal(transient.status, 200, JSON.stringify(transient.body))
  assert.equal(readFileSync(join(projectPartsRoot(PAPER), 'parts', `${transient.body.partId}.md`), 'utf8'), '# Week 1\n')
  assert.equal(submissions.length, 1)
  // Counterfactual: a path escaping the shared project is refused.
  const escaped = await call(instance, 'POST', `/${PAPER}/parts`, { sourceProject: NOTES, sourcePath: '../paper-copy/main.md' })
  assert.equal(escaped.status, 400, JSON.stringify(escaped.body))
})

test('a transient write prunes day-old transient parts of other sources, and nothing else', async () => {
  const name = 'prune-probe'
  createProject({ name, mainFile: 'main.tex', format: 'svg', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  const { app: instance } = app()
  const partsRoot = projectPartsRoot(name)
  const upload = file => {
    const abs = join(uploadsDir, file)
    writeFileSync(abs, `# ${file}\n`)
    return `/api/file?path=${encodeURIComponent(abs)}`
  }
  const old = await call(instance, 'POST', `/${name}/parts/transient`, { sourceUrl: upload('1795000000001-old.md') })
  const fresh = await call(instance, 'POST', `/${name}/parts/transient`, { sourceUrl: upload('1795000000002-fresh.md') })
  const sameSourceOld = await call(instance, 'POST', `/${name}/parts/transient`, { sourceUrl: upload('1795000000003-reclicked.md') })
  // An ordinary part, older than a day, beside them.
  mkdirSync(join(partsRoot, 'parts'), { recursive: true })
  writeFileSync(join(partsRoot, 'parts', 'scratch.md'), '# Scratch\n')
  const manifest = await readProjectPartsManifest(name)
  await writeProjectPartsManifest(name, { ...manifest, parts: [...manifest.parts, {
    id: '11111111-1111-4111-8111-111111111111', kind: 'text', title: 'Scratch', path: 'parts/scratch.md',
    storage: { type: 'project', path: 'parts/scratch.md' },
  }] })
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  for (const path of [`parts/${old.body.partId}.md`, `parts/${sameSourceOld.body.partId}.md`, 'parts/scratch.md']) {
    utimesSync(join(partsRoot, path), twoDaysAgo, twoDaysAgo)
  }
  // A click on a held part finds it and writes nothing, so it prunes nothing.
  const clicked = await call(instance, 'POST', `/${name}/parts/transient`, { sourceUrl: upload('1795000000003-reclicked.md') })
  assert.equal(clicked.body.partId, sameSourceOld.body.partId, 'the part being clicked is served, not pruned')
  assert.ok((await readProjectPartsManifest(name)).parts.some(part => part.id === old.body.partId), 'no write, no prune')
  // The next write -- a new share -- prunes day-old transient parts.
  const next = await call(instance, 'POST', `/${name}/parts/transient`, { sourceUrl: upload('1795000000004-next.md') })
  assert.equal(next.status, 200, JSON.stringify(next.body))
  const ids = (await readProjectPartsManifest(name)).parts.map(part => part.id)
  assert.ok(ids.includes(next.body.partId), 'the part for the source being written stays')
  assert.ok(!ids.includes(old.body.partId), 'a day-old transient part of another source is pruned')
  assert.equal(existsSync(join(partsRoot, 'parts', `${old.body.partId}.md`)), false)
  assert.ok(ids.includes(fresh.body.partId), 'a fresh transient part is untouched')
  assert.ok(ids.includes('11111111-1111-4111-8111-111111111111'), 'an ordinary part is untouched')
  assert.equal(readFileSync(join(partsRoot, 'parts', 'scratch.md'), 'utf8'), '# Scratch\n')
  assert.ok((await readProject(PAPER)).documentRoots.length >= 1, 'committed documents are not parts and are not touched')
})

test.after(async () => {
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

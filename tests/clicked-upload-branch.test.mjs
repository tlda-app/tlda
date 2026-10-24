import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

// Config isolation BEFORE any tlda import: the upload dir and project store
// must be temp dirs, never the live ~/.config.
const root = mkdtempSync(join(tmpdir(), 'tlda-clicked-branch-'))
const configDir = join(root, 'config')
const uploadsDir = join(root, 'uploads')
const projectsDir = join(root, 'projects')
mkdirSync(configDir, { recursive: true })
mkdirSync(uploadsDir, { recursive: true })
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), `uploadDir: ${JSON.stringify(uploadsDir)}\n`)

const express = (await import('express')).default
const { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const { default: projectsRouter } = await import('../server/routes/projects.mjs')

const PROJECT = 'clicked-branch-probe'
createProject({ name: PROJECT, title: 'clicked branch probe', mainFile: 'main.md', format: 'markdown' })
mkdirSync(join(projectsDir, PROJECT, 'source'), { recursive: true })
writeFileSync(join(projectsDir, PROJECT, 'source', 'main.md'), '# Main\n')

function writeUpload(name, bytes) {
  const abs = join(uploadsDir, name)
  writeFileSync(abs, bytes)
  return { abs, url: `/api/file?path=${encodeURIComponent(abs)}` }
}

// The daemon stub records static-upload submissions and accepts them. A re-click
// of an occupied name is the branch tree's answer, not another submit.
function stubApp() {
  const calls = []
  const app = express()
  app.use(express.json())
  app.locals.adoptClickedSourceDocument = async (...args) => {
    calls.push(['adoptClickedSourceDocument', ...args])
    throw new Error(`Project ${PROJECT} has no source checkout binding`)
  }
  app.locals.sourceRoomDaemon = {
    submitFiles: async (name, body) => {
      calls.push(['submitFiles', name, body])
      // The real submission, in the same motion the daemon makes: accept a
      // revision carrying the filed file, advance the head to it, land the
      // file in the live source tree the docs resolvers read (the publish's
      // swap), and record the build phase — the certificate is these existing
      // records, not a simulated output file.
      const lifecycle = await sourceLifecycleStore(name, {
        context: { referencedRoots: (body?.files || []).map(f => f.path) },
      })
      const git = await lifecycle.gitRepository()
      const parent = await git.head(name)
      const revision = await git.acceptRevision({
        project: name,
        parent,
        files: body?.files || [],
        message: 'test clicked-file filing',
      })
      await git.advanceHead(name, revision, parent)
      for (const file of body?.files || []) {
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

async function postParts(app, body) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${PROJECT}/parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  } finally {
    server.close()
  }
}

test('a click files the upload into the project branch and resolves that file directly', async () => {
  // Skip, 2026-10-04: "it should be added to whatever fucking project i click
  // on it from" and "we ONLY have live updating documents. that's the fucking
  // design." The opened document is the branch file — versioned, editable,
  // synced, in history — never a display copy under parts/.
  const { app, calls } = stubApp()
  const upload = writeUpload('1791406522606-register-proposals.md', '# Register proposals\n\nv1\n')
  const res = await postParts(app, {
    sourcePath: 'scratch/register-proposals.md',
    title: 'register-proposals.md',
    sourceUrl: upload.url,
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.kind, 'project-document')
  assert.equal(res.body.live, true)
  assert.equal(res.body.projectPath, 'scratch/register-proposals.md')
  assert.equal(res.body.outputFile, 'scratch/register-proposals.html')
  assert.equal(res.body.branchAdd.path, 'scratch/register-proposals.md')
  assert.equal(res.body.branchAdd.reused, false)
  const submitted = calls.filter(([op]) => op === 'submitFiles')
  assert.equal(submitted.length, 1, `exactly one submission: ${JSON.stringify(calls)}`)
  const [, name, body] = submitted[0]
  assert.equal(name, PROJECT)
  assert.equal(body.files[0].path, 'scratch/register-proposals.md')
  assert.equal(body.files[0].content, '# Register proposals\n\nv1\n')
  assert.equal(body.files[0].encoding, 'utf8')
  assert.equal(body.expectedRevision, null)
})

test('a non-markdown upload is refused before the branch is touched', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('1791406522606-data.txt', 'not markdown\n')
  const res = await postParts(app, {
    sourcePath: '/abs/scratch/data.txt',
    title: 'data.txt',
    sourceUrl: upload.url,
  })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 0)
})

test('a refused checkout submission never substitutes the older uploaded bytes', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('1791406522606-current-notes.md', '# Older uploaded contents\n')
  app.locals.adoptClickedSourceDocument = async () => {
    throw new Error('verified owner refused checkout submission: WrongHead')
  }
  const res = await postParts(app, {
    sourcePath: '/author/scratch/current-notes.md',
    title: 'current-notes.md',
    sourceUrl: upload.url,
  })
  assert.equal(res.status, 500)
  assert.match(res.body.error, /WrongHead/)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 0)
})

test('unreachable live source with an uploaded copy fails without filing the copy', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('old-outline.md', '# Stale outline\n')
  const res = await postParts(app, { sourcePath: '/author/outline.md', sourceUrl: upload.url })
  assert.equal(res.status, 500)
  assert.match(res.body.error, /no source checkout binding/)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 0)
})

test('a stored upload path remains a legitimate static attachment', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('static-upload.md', '# Static attachment\n')
  const res = await postParts(app, { sourcePath: upload.abs, sourceUrl: upload.url })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(calls.filter(([op]) => op === 'adoptClickedSourceDocument').length, 0)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1)
})

test('an upload outside the upload directory falls through to the legacy leg with a clear error', async () => {
  const { app, calls } = stubApp()
  const res = await postParts(app, {
    sourcePath: 'scratch/member.md',
    title: 'member.md',
    sourceUrl: '/api/file?path=%2Fsomewhere%2Felse%2Fmember.md',
  })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 0)
})

test('a click with no upload and no binding reports the legacy chain error', async () => {
  const { app, calls } = stubApp()
  const res = await postParts(app, { sourcePath: '/abs/scratch/member.md', title: 'member.md' })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /uploaded attachment|checkout binding|daemon/i)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 0)
})

test('an unknown project is a 404', async () => {
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/no-such-project/parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x.md' }),
    })
    assert.equal(res.status, 404)
  } finally {
    server.close()
  }
})

test.after(async () => {
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

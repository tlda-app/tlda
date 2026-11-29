import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    return null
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
      const previous = parent ? await git.readManifest(parent) : []
      const replaced = new Set((body.files || []).map(file => file.path))
      const revision = await git.acceptRevision({
        project: name,
        parent,
        files: [
          ...previous.filter(file => !replaced.has(file.path)).map(file => ({ path: file.path, sha: file.sha256 })),
          ...(body.files || []),
        ],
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
  assert.equal(res.body.projectPath, '1791406522606-register-proposals.md')
  assert.equal(res.body.outputFile, '1791406522606-register-proposals.html')
  assert.equal(res.body.branchAdd.projectPath, '1791406522606-register-proposals.md')
  assert.equal(res.body.branchAdd.added, true)
  const submitted = calls.filter(([op]) => op === 'submitFiles')
  assert.equal(submitted.length, 1, `exactly one submission: ${JSON.stringify(calls)}`)
  const [, name, body] = submitted[0]
  assert.equal(name, PROJECT)
  assert.equal(body.files[0].path, '1791406522606-register-proposals.md')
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

test('an accepted file with a missing declaration refuses before waiting for its viewer', { timeout: 10000 }, async () => {
  const { app } = stubApp()
  app.locals.adoptClickedSourceDocument = async name => {
    const submitted = await app.locals.sourceRoomDaemon.submitFiles(name, {
      files: [{ path: 'undeclared.md', content: '# Accepted but undeclared\n' }],
    })
    return { tracked: true, path: 'undeclared.md', submission: { ok: true, revision: submitted.body.revision } }
  }
  const res = await postParts(app, { sourcePath: '/author/undeclared.md' })
  assert.equal(res.status, 409, JSON.stringify(res.body))
  assert.match(res.body.error, /undeclared\.md.*exists.*missing.*document root/i)
})

test('a sender path outside every bound checkout files its uploaded attachment', async () => {
  const { app, calls } = stubApp()
  const upload = writeUpload('old-outline.md', '# Stale outline\n')
  const res = await postParts(app, { sourcePath: '/author/outline.md', sourceUrl: upload.url })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.projectPath, 'old-outline.md')
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1)
})

test('distinct uploads with the same sender filename stay distinct; a re-click preserves edits', async () => {
  const { app, calls } = stubApp()
  const first = writeUpload('1791406522700-chat.md', '# First range\n')
  const second = writeUpload('1791406522800-chat.md', '# Second range\n')
  const click = upload => postParts(app, { sourcePath: 'chat.md', sourceUrl: upload.url })
  const a = await click(first)
  const b = await click(second)
  assert.equal(a.status, 200, JSON.stringify(a.body))
  assert.equal(b.status, 200, JSON.stringify(b.body))
  assert.notEqual(a.body.projectPath, b.body.projectPath)
  const lifecycle = await sourceLifecycleStore(PROJECT)
  const git = await lifecycle.gitRepository()
  const accepted = await git.head(PROJECT)
  const files = await git.readRevisionFiles(accepted, [a.body.projectPath, b.body.projectPath])
  assert.equal(files.get(a.body.projectPath).toString(), '# First range\n')
  assert.equal(files.get(b.body.projectPath).toString(), '# Second range\n')
  await app.locals.sourceRoomDaemon.submitFiles(PROJECT, {
    files: [{ path: b.body.projectPath, content: '# Edited second range\n', encoding: 'utf8' }],
    expectedRevision: accepted,
  })
  const submits = calls.filter(([op]) => op === 'submitFiles').length
  const reopened = await click(second)
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body))
  assert.equal(reopened.body.projectPath, b.body.projectPath)
  assert.equal(reopened.body.branchAdd.added, false)
  assert.equal(calls.filter(([op]) => op === 'submitFiles').length, submits)
  const edited = await git.readRevisionFiles(await git.head(PROJECT), [b.body.projectPath])
  assert.equal(edited.get(b.body.projectPath).toString(), '# Edited second range\n')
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

test('a relative path is checked segment by segment before the accepted source is consulted', async () => {
  const { app, calls } = stubApp()
  for (const sourcePath of ['../outside.md', 'notes/../../outside.md', '.hidden/x.md', 'notes/.x.md', 'notes/x.txt', '']) {
    const res = await postParts(app, { sourcePath, title: 'x' })
    assert.equal(res.status, 400, `${JSON.stringify(sourcePath)}: ${JSON.stringify(res.body)}`)
    assert.match(res.body.error, /not a project-relative Markdown path/)
  }
  // A dot run inside a name is not a parent segment; backslashes and a leading
  // ./ normalise. These reach the accepted-source lookup and are absent there.
  for (const sourcePath of ['notes/a..b.md', './notes\\a..b.md']) {
    const res = await postParts(app, { sourcePath, title: 'x' })
    assert.equal(res.status, 404, `${JSON.stringify(sourcePath)}: ${JSON.stringify(res.body)}`)
    assert.match(res.body.error, /notes\/a\.\.b\.md is not in the accepted source/)
  }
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

test('filed chat ranges open beside compiled documents', { concurrency: 2 }, async t => {
  await Promise.all([
    ['qmd', 'main.qmd', '# Existing deck\n'],
    ['svg', 'main.tex', '\\documentclass{article}\\begin{document}Existing paper\\end{document}\n'],
  ].map(([format, mainFile, source]) => t.test(`filed chat range in ${format}`, async t => {
    const { readProject } = await import('../server/lib/project-store.mjs')
    const { liveMarkdownColumnForPage } = await import('../server/lib/historical-markdown.mjs')
    const name = `filed-range-${format}`
    const originalRoots = [{ path: mainFile, format }]
    createProject({ name, mainFile, format, documentRoots: originalRoots })
    writeFileSync(join(projectsDir, name, 'source', mainFile), source)
    const { app, calls } = stubApp()
    const content = '# Chat range\n\nThe selected conversation belongs in this project.\n'
    const upload = writeUpload(`${name}-chat.md`, content)
    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    t.after(() => { server.closeAllConnections(); server.close() })
    const click = async () => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/parts`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePath: 'chat.md', sourceUrl: upload.url }),
      })
      const body = await response.json()
      assert.equal(response.status, 200, JSON.stringify(body))
      return body
    }
    const filed = await click()
    assert.equal(filed.live, true)
    assert.equal(filed.kind, 'project-document')
    const project = await readProject(name)
    assert.deepEqual(project.documentRoots, [...originalRoots, { path: filed.projectPath, format: 'markdown' }])
    const column = await liveMarkdownColumnForPage(name, project, filed.outputFile)
    assert.equal(column?.sourceFile, filed.projectPath, 'the reader resolves the filed project file')
    assert.equal(column?.sourceRoot, join(projectsDir, name, 'source'))
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const bytes = await git.readRevisionFiles(await git.head(name), [filed.projectPath])
    assert.equal(bytes.get(filed.projectPath).toString(), content)
    const reopened = await click()
    assert.equal(reopened.projectPath, filed.projectPath)
    assert.equal(reopened.branchAdd.added, false)
    assert.deepEqual((await readProject(name)).documentRoots, project.documentRoots)
    assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1)
  })))
})

test('accepted branch markdown (such as a voice recording transcript) files into documentRoots and serves as a project document', { concurrency: 2 }, async t => {
  await Promise.all([
    ['qmd', 'main.qmd', '# Existing deck\n'],
    ['svg', 'main.tex', '\\documentclass{article}\\begin{document}Existing paper\\end{document}\n'],
  ].map(([format, mainFile, source]) => t.test(`accepted transcript in ${format}`, async t => {
    const { readProject } = await import('../server/lib/project-store.mjs')
    const { liveMarkdownColumnForPage } = await import('../server/lib/historical-markdown.mjs')
    const name = `filed-transcript-${format}`
    const originalRoots = [{ path: mainFile, format }]
    createProject({ name, mainFile, format, documentRoots: originalRoots })
    writeFileSync(join(projectsDir, name, 'source', mainFile), source)
    const { app, calls } = stubApp()
    const content = '# Transcript\n\nVoice recording saved into the project.\n'
    const submitted = await app.locals.sourceRoomDaemon.submitFiles(name, {
      files: [{ path: 'transcript.md', content, encoding: 'utf8' }],
      expectedRevision: null,
    })
    assert.equal(submitted.status, 200)
    assert.equal(submitted.body?.ok, true)

    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    t.after(() => { server.closeAllConnections(); server.close() })

    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath: 'transcript.md', title: 'transcript.md' }),
    })
    const filed = await response.json()
    assert.equal(response.status, 200, JSON.stringify(filed))
    assert.equal(filed.live, true)
    assert.equal(filed.kind, 'project-document')
    assert.equal(filed.projectPath, 'transcript.md')
    assert.equal(filed.outputFile, 'transcript.html')
    assert.equal(filed.branchAdd.added, false)
    assert.equal(filed.branchAdd.revision, submitted.body.revision)

    const project = await readProject(name)
    assert.deepEqual(project.documentRoots, [...originalRoots, { path: 'transcript.md', format: 'markdown' }])
    const column = await liveMarkdownColumnForPage(name, project, 'transcript.html')
    assert.equal(column?.sourceFile, 'transcript.md')
    assert.equal(column?.sourceRoot, join(projectsDir, name, 'source'))
    // Declaring an already-accepted branch markdown file does not re-submit bytes.
    assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1)
  })))
})

test('a project-relative file already in the accepted source is declared as it stands', async () => {
  // rehearse files rehearsals/<id>.md through source-room/files, then declares it.
  const { readProject } = await import('../server/lib/project-store.mjs')
  const { liveMarkdownColumnForPage } = await import('../server/lib/historical-markdown.mjs')
  const name = 'rehearsal-deck-probe'
  const originalRoots = [{ path: 'deck.qmd', format: 'qmd' }]
  createProject({ name, mainFile: 'deck.qmd', format: 'qmd', documentRoots: originalRoots })
  writeFileSync(join(projectsDir, name, 'source', 'deck.qmd'), '# Deck\n')
  const { app, calls } = stubApp()
  const content = '# Rehearsal: Deck (deck-1)\n\n<details>\n<summary>Slide 1</summary>\n\nclean\n\n</details>\n'
  await app.locals.sourceRoomDaemon.submitFiles(name, { files: [{ path: 'rehearsals/deck-1.md', content, encoding: 'utf8' }], expectedRevision: null })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const post = body => fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/parts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, body: await r.json() }))
    const filed = await post({ sourcePath: 'rehearsals/deck-1.md', title: 'Rehearsal: Deck (deck-1)' })
    assert.equal(filed.status, 200, JSON.stringify(filed.body))
    assert.equal(filed.body.projectPath, 'rehearsals/deck-1.md')
    assert.equal(filed.body.outputFile, 'rehearsals/deck-1.html')
    assert.equal(filed.body.branchAdd.added, false)
    const project = await readProject(name)
    assert.deepEqual(project.documentRoots, [...originalRoots, { path: 'rehearsals/deck-1.md', format: 'markdown' }])
    const column = await liveMarkdownColumnForPage(name, project, filed.body.outputFile)
    assert.equal(column?.sourceFile, 'rehearsals/deck-1.md')
    assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1, 'declaring submits nothing')
    // Counterfactual: a relative path the accepted source does not hold is refused, not uploaded.
    const missing = await post({ sourcePath: 'rehearsals/absent.md', title: 'absent' })
    assert.equal(missing.status, 404, JSON.stringify(missing.body))
    assert.match(missing.body.error, /not in the accepted source/)
    assert.equal(calls.filter(([op]) => op === 'submitFiles').length, 1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

for (const order of ['upload-first', 'checkout-first']) {
  test(`overlapping upload and checkout adoption preserve both roots: ${order}`, { timeout: 30000 }, async t => {
    const { readProject } = await import('../server/lib/project-store.mjs')
    const { createGitSyncManager } = await import('../daemon/git-sync-manager.mjs')
    const name = `clicked-${order}`
    const initialRoots = [{ path: 'main.qmd', format: 'qmd' }]
    createProject({ name, mainFile: 'main.qmd', format: 'qmd', documentRoots: initialRoots })
    writeFileSync(join(projectsDir, name, 'source', 'main.qmd'), '# Main\n')
    const checkout = join(root, name)
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    git('init', '-b', 'main', checkout)
    writeFileSync(join(checkout, 'main.qmd'), '# Main\n')
    git('-C', checkout, 'add', '.')
    git('-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'base')
    writeFileSync(join(checkout, 'adopted.md'), '# Adopted\n')
    const { app } = stubApp()
    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    t.after(() => { server.closeAllConnections(); server.close() })
    const post = async (path, body, expectedStatus = 200) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      const result = await response.json()
      assert.equal(response.status, expectedStatus, JSON.stringify(result))
      return result
    }
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    t.after(() => resume.resolve())
    const manager = createGitSyncManager({
      bindingsFile: join(root, `${name}-bindings.json`), daemonId: name, server: 'http://unused.test',
      log: { info() {}, warn() {}, error() {} }, watch: () => ({ on() {}, close() {} }),
      addDocumentRoot: async request => {
        assert.deepEqual(request, { project: name, path: 'adopted.md' }, 'adoption sends no stale root list')
        if (order === 'upload-first') { entered.resolve(); await resume.promise }
        const result = await post(`/${name}/document-roots`, { path: request.path })
        return result.documentRoots
      },
      createProjectSync: () => ({
        members: async () => [], watchedMembers: async () => [], recover: async () => ({ ok: true }),
        editClusterSettled: async () => ({ ok: true, status: 'equal-tree', revision: null }),
        submitCurrent: async () => ({ ok: true, revision: null }), fetchHead: async () => null,
        standOnWorkBranch: async () => ({ ok: true }), setDocumentRoots() {},
      }),
    })
    t.after(() => manager.closeAll())
    // Both orders start with the same old checkout binding, before the upload.
    manager.bindSource(name, checkout, { documentRoots: initialRoots })
    const adopt = () => manager.remoteOperation(name, 'adopt-document', { path: join(checkout, 'adopted.md') })
    const upload = writeUpload(`${name}-upload.md`, '# Uploaded\n')
    const clickUpload = () => post(`/${name}/parts`, { sourcePath: upload.abs, sourceUrl: upload.url })
    let filed
    if (order === 'upload-first') {
      const adopting = adopt()
      await entered.promise
      filed = await clickUpload()
      resume.resolve()
      await adopting
    } else {
      const submitFiles = app.locals.sourceRoomDaemon.submitFiles
      app.locals.sourceRoomDaemon.submitFiles = async (...args) => {
        entered.resolve()
        await resume.promise
        return submitFiles(...args)
      }
      const filing = clickUpload()
      await entered.promise
      await adopt()
      resume.resolve()
      filed = await filing
    }
    const roots = (await readProject(name)).documentRoots
    assert.deepEqual(roots.map(root => root.path).sort(), ['main.qmd', 'adopted.md', filed.projectPath].sort())
    await adopt()
    assert.deepEqual((await readProject(name)).documentRoots, roots, 'adoption re-click retains the upload')

    // An old daemon posts a full list calculated before the upload existed.
    // The receiver must preserve the upload even before that daemon upgrades.
    const staleList = [...initialRoots, { path: 'adopted.md', format: 'markdown' }]
    for (const base of [{}, { expectedDocumentRoots: initialRoots }]) {
      const refused = await post('', { name, relink: true, documentRoots: staleList, ...base }, 409)
      assert.ok(refused.error.includes(filed.projectPath), refused.error)
      assert.deepEqual((await readProject(name)).documentRoots, roots)
    }

    // Explicit relinking is still a replacement, unlike a clicked addition.
    const relinked = await post('', { name, relink: true, mainFile: 'main.qmd', format: 'qmd', documentRoots: initialRoots, expectedDocumentRoots: roots })
    assert.deepEqual(relinked.documentRoots, initialRoots)
    assert.deepEqual(relinked.removedRoots.sort(), ['adopted.md', filed.projectPath].sort())
  })
}

test('path-only server relink retains a mixed declaration and infers new roots by their own types', async t => {
  const { readProject, updateProject } = await import('../server/lib/project-store.mjs')
  const name = 'mixed-root-relink'
  const existing = [
    { path: 'deck.qmd', format: 'qmd' },
    { path: 'notes.md', format: 'markdown' },
    { path: 'quarto.md', format: 'qmd' },
  ]
  createProject({ name, mainFile: 'deck.qmd', format: 'qmd', documentRoots: existing })
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, relink: true, mainFile: 'deck.qmd', format: 'qmd',
      documentRoots: ['deck.qmd', 'notes.md', 'quarto.md', 'new.markdown'], expectedDocumentRoots: existing }),
  })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  const expected = [...existing, { path: 'new.markdown', format: 'markdown' }]
  assert.deepEqual(body.documentRoots, expected)
  assert.deepEqual((await readProject(name)).documentRoots, expected)

  // The generic physical writer obeys the same rule even without the route.
  const updated = await updateProject(name, { documentRoots: [...expected.map(root => root.path), 'paper.tex'] })
  assert.deepEqual(updated.documentRoots, [...expected, { path: 'paper.tex', format: 'svg' }])
  const created = createProject({ name: 'mixed-root-create', mainFile: 'deck.qmd', format: 'qmd', documentRoots: ['deck.qmd', 'notes.md'] })
  assert.deepEqual(created.documentRoots, existing.slice(0, 2))
})

for (const [label, options, expected] of [
  ['omitted-roots', { mainFile: 'authored.md', format: 'qmd' }, [{ path: 'authored.md', format: 'qmd' }]],
  ['path-only-roots', { mainFile: 'authored.md', format: 'qmd', documentRoots: ['notes.md', 'authored.md'] }, [{ path: 'notes.md', format: 'markdown' }, { path: 'authored.md', format: 'qmd' }]],
  ['typed-primary', { mainFile: 'authored.md', format: 'qmd', documentRoots: [{ path: 'authored.md', format: 'markdown' }, 'notes.md'] }, [{ path: 'authored.md', format: 'markdown' }, { path: 'notes.md', format: 'markdown' }]],
  ['explicit-slides', { mainFile: 'deck.html', format: 'slides', documentRoots: ['deck.html', 'notes.md'] }, [{ path: 'deck.html', format: 'slides' }, { path: 'notes.md', format: 'markdown' }]],
  ['inferred', { mainFile: 'authored.md', documentRoots: ['authored.md', 'deck.qmd'] }, [{ path: 'authored.md', format: 'markdown' }, { path: 'deck.qmd', format: 'qmd' }]],
  ['copied-typed-payload', { mainFile: 'authored.md', format: 'qmd', documentRoots: [{ path: 'authored.md', format: 'markdown' }, { path: 'README', format: 'html' }, { path: 'note.custom', format: 'qmd' }] }, [{ path: 'authored.md', format: 'markdown' }, { path: 'README', format: 'html' }, { path: 'note.custom', format: 'qmd' }]],
]) {
  test(`server create format table: ${label}`, async t => {
    const { app } = stubApp()
    const server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    t.after(() => { server.closeAllConnections(); server.close() })
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `format-${label}`, ...options }),
    })
    const body = await response.json()
    assert.equal(response.status, 201, JSON.stringify(body))
    assert.deepEqual(body.documentRoots, expected)
  })
}

test('replacement project format is metadata, while explicit per-root formats override', async t => {
  const { readProject } = await import('../server/lib/project-store.mjs')
  const name = 'replacement-format-scope'
  const existing = [{ path: 'authored.md', format: 'markdown' }, { path: 'notes.md', format: 'markdown' }]
  createProject({ name, mainFile: 'authored.md', format: 'markdown', documentRoots: existing })
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const post = async (documentRoots, expectedDocumentRoots, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, relink: true, mainFile: 'authored.md', format: 'qmd', documentRoots, expectedDocumentRoots }),
    })
    const body = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return body
  }
  assert.deepEqual((await post(['authored.md', 'notes.md'], existing)).documentRoots, existing)
  const overridden = [{ path: 'authored.md', format: 'qmd' }, existing[1]]
  assert.deepEqual((await post(overridden, existing)).documentRoots, overridden)
  for (const bad of ['unknown.extension', { path: 'authored.md', format: 'invalid' }]) {
    const refused = await post([bad, 'notes.md'], overridden, 409)
    assert.match(refused.error, /cannot be inferred|unsupported explicit format/)
    assert.deepEqual((await readProject(name)).documentRoots, overridden)
  }
})

test('add retains typed unknown roots and refuses new unknown or non-contained paths', async t => {
  const { readProject } = await import('../server/lib/project-store.mjs')
  const name = 'typed-root-add'
  const existing = [
    { path: 'main.tex', format: 'svg' },
    { path: 'README', format: 'markdown' },
    { path: 'note.custom', format: 'qmd' },
  ]
  createProject({ name, mainFile: 'main.tex', documentRoots: existing })
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const add = async (path, status) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/document-roots`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
    })
    const body = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return body
  }
  for (const path of ['README', 'note.custom', './README']) {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual((await add(path, 200)).documentRoots, existing)
    }
  }
  for (const path of ['UNTYPED', 'new.custom']) {
    assert.match((await add(path, 400)).error, /cannot be inferred/)
    assert.deepEqual((await readProject(name)).documentRoots, existing)
  }
  for (const path of ['/README', '../README', 'dir/../README', 'dir//README', 'dir/./README']) {
    assert.match((await add(path, 400)).error, /invalid project document path/)
    assert.deepEqual((await readProject(name)).documentRoots, existing)
  }
  const expected = [...existing, { path: 'new.md', format: 'markdown' }]
  assert.deepEqual((await add('new.md', 200)).documentRoots, expected)
  assert.deepEqual((await readProject(name)).documentRoots, expected)
})

test('empty declarations survive create, replacement and a no-argument relink payload', async t => {
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const name = 'empty-root-preservation'
  const post = async (body, status) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mainFile: 'main.tex', format: 'svg', ...body }),
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  assert.deepEqual((await post({ documentRoots: [] }, 201)).documentRoots, [])
  assert.deepEqual((await post({ relink: true, documentRoots: [], expectedDocumentRoots: [] }, 200)).documentRoots, [])
  const roots = [{ path: 'main.tex', format: 'svg' }]
  assert.deepEqual((await post({ relink: true, documentRoots: roots, expectedDocumentRoots: [] }, 200)).documentRoots, roots)
  assert.deepEqual((await post({ relink: true, documentRoots: [], expectedDocumentRoots: roots }, 200)).documentRoots, [])
})

test('add treats an invalid legacy format as prior state, not a new explicit choice', async t => {
  const { readProject } = await import('../server/lib/project-store.mjs')
  const name = 'legacy-root-add'
  createProject({ name, mainFile: 'main.md', format: 'markdown' })
  // A legacy record predates write-time validation. Seed that on-disk state,
  // then exercise the real additive endpoint and physical metadata writer.
  const file = join(projectsDir, name, 'project.json')
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  legacy.documentRoots = [{ path: 'main.md', format: 'invalid-old-format' }]
  writeFileSync(file, JSON.stringify(legacy))
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/document-roots`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'main.md' }),
  })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.deepEqual(body.documentRoots, [{ path: 'main.md', format: 'markdown' }])
  assert.deepEqual((await readProject(name)).documentRoots, body.documentRoots)
})

test.after(async () => {
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

test('a filed Markdown upload names its uploaded links by bare name, never by host or server path', async () => {
  const { app, calls } = stubApp()
  const dep = writeUpload('1791406522700-using-tlda.md', '# Using\n')
  const image = writeUpload('1791406522701-plot.png', 'png')
  const body = [
    `- [Using](https://tlda.example${dep.url}) and [again](${dep.url}#linking)`,
    `- ![plot](${image.url}&download=1)`,
    '- [elsewhere](https://other.example/api/file?path=%2Fapp%2Fpersist%2Fuploads%2Fz.png)',
    '- [outside](/api/file?path=%2Fetc%2Fpasswd) and [relative](hosting.md)',
    '',
  ].join('\n')
  const upload = writeUpload('1791406522702-README.md', body)
  const res = await postParts(app, { sourcePath: 'docs/README.md', title: 'README.md', sourceUrl: upload.url })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const [, , submitted] = calls.find(([op]) => op === 'submitFiles')
  const filed = submitted.files[0].content
  assert.equal(filed, [
    '- [Using](/api/file?path=1791406522700-using-tlda.md) and [again](/api/file?path=1791406522700-using-tlda.md#linking)',
    '- ![plot](/api/file?path=1791406522701-plot.png&download=1)',
    '- [elsewhere](https://other.example/api/file?path=%2Fapp%2Fpersist%2Fuploads%2Fz.png)',
    '- [outside](/api/file?path=%2Fetc%2Fpasswd) and [relative](hosting.md)',
    '',
  ].join('\n'))
  assert.ok(!filed.includes(encodeURIComponent(uploadsDir)) && !filed.includes('tlda.example'))

  // A bare name clicked from the filed copy resolves inside the upload directory.
  const again = await postParts(stubApp().app, { sourcePath: 'using-tlda.md', title: 'using-tlda.md', sourceUrl: '/api/file?path=1791406522700-using-tlda.md' })
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.projectPath, '1791406522700-using-tlda.md')
  const escape = await postParts(stubApp().app, { sourcePath: 'x.md', title: 'x.md', sourceUrl: '/api/file?path=..' })
  assert.notEqual(escape.status, 200)
})

test('/api/file reads a bare upload name inside the upload directory and nothing outside it', async () => {
  const { resolveUploadPath, RESOLVED_UPLOAD_DIR } = await import('../server/routes/fleet.mjs')
  const inside = p => p.startsWith(`${RESOLVED_UPLOAD_DIR}/`)
  assert.equal(resolveUploadPath('1791406522700-using-tlda.md'), join(RESOLVED_UPLOAD_DIR, '1791406522700-using-tlda.md'))
  assert.equal(resolveUploadPath(join(uploadsDir, 'a.md')), join(RESOLVED_UPLOAD_DIR, 'a.md'))
  for (const escape of ['..', '../x.md', 'sub/../../x.md', '/etc/passwd', '.']) assert.equal(inside(resolveUploadPath(escape)), false, escape)
})

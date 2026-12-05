import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore } from '../lib/project-store.mjs'

// A project's document roots are written when it is created, and `tlda project
// link` on an existing project used to leave them alone: the server kept
// building the file the project was first linked with. These assert that a
// relink rewrites them and that a plain create still refuses a name that is taken.
test('a relink rewrites the roots; a plain create of a taken name is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-relink-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const post = body => fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const read = async () => (await fetch(`${base}/topics`)).json()

    // A build had already written the axes it routes by, for the markdown file.
    const { updateProject } = await import('../lib/project-store.mjs')

    const created = await post({
      name: 'topics', title: 'Topics',
      documentRoots: [{ path: 'scratchpad/topics-doc.md', format: 'markdown' }],
    })
    assert.equal(created.status, 201)
    await updateProject('topics', { sourceFormat: 'md', renderer: 'markdown', documentFormat: 'html' })

    const relinkBody = {
      name: 'topics', title: 'Topics',
      documentRoots: [{ path: 'supplemental/final-project-topics.qmd', format: 'qmd' }],
    }

    // Without `relink`, the taken name is refused and nothing changes.
    assert.equal((await post(relinkBody)).status, 409)
    assert.deepEqual((await read()).documentRoots.map(root => root.path), ['scratchpad/topics-doc.md'])

    // A relink that drops a root without the caller's base is refused, and
    // nothing changes: the caller has to say which declaration it replaces.
    const unbased = await post({ ...relinkBody, relink: true })
    assert.equal(unbased.status, 409)
    assert.match((await unbased.json()).error, /relink refused; it would remove document roots \["scratchpad\/topics-doc\.md"\]/)
    assert.deepEqual((await read()).documentRoots.map(root => root.path), ['scratchpad/topics-doc.md'])

    // With `relink` and the declaration it replaces, the stored record follows
    // the document just linked, and a fresh read returns it.
    const relinked = await post({ ...relinkBody, relink: true, expectedDocumentRoots: (await read()).documentRoots })
    assert.equal(relinked.status, 200)
    const relinkedBody = await relinked.json()
    assert.equal(relinkedBody.relinked, true)
    // The root the relink took out is named in the response.
    assert.deepEqual(relinkedBody.removedRoots, ['scratchpad/topics-doc.md'])
    const after = await read()
    assert.deepEqual(after.documentRoots, [{ path: 'supplemental/final-project-topics.qmd', format: 'qmd' }])
    assert.equal(after.mainFile, undefined, 'a project has no main file')
    assert.equal(after.format, undefined, 'a project has no format of its own')
    assert.deepEqual(after.documentRoots, [{ path: 'supplemental/final-project-topics.qmd', format: 'qmd' }])
    assert.equal(after.title, 'Topics')
    // The build routes by the axes, so they must now say Quarto, not markdown.
    assert.equal(after.sourceFormat, 'qmd')
    assert.equal(after.renderer, 'quarto')

    // A relink of a name that does not exist creates it, as before.
    const fresh = await post({ ...relinkBody, name: 'fresh', relink: true })
    assert.equal(fresh.status, 201)
    assert.equal((await fresh.json()).relinked, undefined)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

// A project is its document roots. A create or relink that sends only roots
// records the format their build is owned by; a body format is the named
// root's own format, not the record's.
test('roots alone create and relink a project; a main file or project format is refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-roots-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const post = body => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const read = async () => (await fetch(`${base}/notes`)).json()

    const created = await post({ name: 'notes', documentRoots: [{ path: 'a.md', format: 'markdown' }, { path: 'b.md', format: 'markdown' }] })
    assert.equal(created.status, 201)
    assert.equal((await read()).sourceFormat, 'md', 'its axes follow its Markdown roots')
    assert.equal((await read()).documentFormat, undefined, 'a project has no document format')
    assert.equal((await read()).format, undefined, 'a project has no format of its own')
    assert.equal((await read()).mainFile, undefined, 'no main file is invented')

    // A relink to a deck beside the notes: the deck owns the build.
    const before = (await read()).documentRoots
    const relinked = await post({ name: 'notes', relink: true, expectedDocumentRoots: before,
      documentRoots: [{ path: 'a.md', format: 'markdown' }, { path: 'b.md', format: 'markdown' }, { path: 'talk.qmd', format: 'qmd' }] })
    assert.equal(relinked.status, 200)
    assert.equal((await read()).renderer, 'quarto', 'the deck owns the build')

    // A root's own format is how a .md is rendered by Quarto; the others keep theirs.
    const formatted = await post({ name: 'notes', relink: true, expectedDocumentRoots: (await read()).documentRoots,
      documentRoots: [{ path: 'a.md', format: 'qmd' }, 'b.md', 'talk.qmd'] })
    assert.equal(formatted.status, 200)
    const roots = (await read()).documentRoots
    assert.deepEqual(roots.map(r => [r.path, r.format]), [['a.md', 'qmd'], ['b.md', 'markdown'], ['talk.qmd', 'qmd']])

    // A sender still naming a main file and a project format is refused with what
    // it sent, and nothing is created: it would otherwise get a project with no document.
    const stale = await post({ name: 'stale', mainFile: 'main.tex', format: 'svg' })
    assert.equal(stale.status, 400)
    assert.match((await stale.json()).error, /mainFile "main\.tex" and format "svg".*documentRoots null.*Nothing was created/)
    assert.equal((await fetch(`${base}/stale`)).status, 404)
    // Nor is a relink changed by one.
    const staleRelink = await post({ name: 'notes', relink: true, expectedDocumentRoots: (await read()).documentRoots,
      mainFile: 'b.md', documentRoots: ['b.md'] })
    assert.equal(staleRelink.status, 400)
    assert.deepEqual((await read()).documentRoots.map(r => r.path), ['a.md', 'b.md', 'talk.qmd'])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

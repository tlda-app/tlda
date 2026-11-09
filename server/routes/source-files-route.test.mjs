import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import routes from './projects.mjs'
import { closeProjectStore, initProjectStore, sourceLifecycleStore, updateProject } from '../lib/project-store.mjs'

test('readable source files are the declared roots and what they reach, never the rest of the tracked tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-files-'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', routes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/api/projects`
    const files = [
      { path: 'CLAUDE.md', content: '# Guidance\nSee [the contributor rules](AGENTS.md).\n' },
      { path: 'AGENTS.md', content: '# Rules\n' },
      { path: 'projects/private/MEMORY.md', content: '# Private memory\n' },
      { path: 'history/skip.md', content: '# Chat history\n' },
    ]
    for (const name of ['guidance', 'declared']) {
      const created = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, mainFile: 'CLAUDE.md', format: 'markdown' }) })
      assert.equal(created.status, 201)
      const git = await (await sourceLifecycleStore(name)).gitRepository()
      await git.advanceHead(name, await git.acceptRevision({ project: name, files }), null)
    }
    // A project from before roots were recorded: the daemon accepted every
    // root-shaped file on its branch, which here is the whole tree.
    await updateProject('guidance', { documentRoots: null })
    const undeclared = await (await fetch(`${url}/guidance/source-files`)).json()
    assert.deepEqual(undeclared.files.sort(), ['AGENTS.md', 'CLAUDE.md'])
    assert.match(undeclared.sourceRevision, /^[0-9a-f]{40}$/)
    // Declared roots are accepted as exactly their closure, so the revision is the answer.
    const declared = await (await fetch(`${url}/declared/source-files`)).json()
    assert.equal(declared.files.length, files.length)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
